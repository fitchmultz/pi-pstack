#!/usr/bin/env node
// Lists, replies to, and resolves GitHub pull request review threads using the
// shared watch-pr repository config and gh-client routing.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { QueryError, createGhClient, formatRateLimit } from "./gh-client.mjs";
import { createGitHub } from "./github.mjs";
import {
  ConfigError,
  configPath,
  loadConfig,
  parsePrTarget,
  resolveGitHubCli,
  resolveRepo,
  settingsFor,
} from "./repo-config.mjs";
import { actionableThreads, formatThreadList, unaddressedIssueComments } from "./threads.mjs";
import { EXIT } from "./verdict.mjs";

const USAGE = `Usage: pr-threads.mjs [<number|url>] [--repo OWNER/NAME] [--list] [--all] [--json]
       pr-threads.mjs [<number|url>] [--repo OWNER/NAME] --reply <threadId> --body-file <path>
       pr-threads.mjs [<number|url>] [--repo OWNER/NAME] --resolve <threadOrCommentId>
       pr-threads.mjs [<number|url>] [--repo OWNER/NAME] --batch <file|->
       pr-threads.mjs <number|url> [--repo OWNER/NAME] --patch-body <file|->

Lists unresolved PR review threads and unaddressed PR conversation comments, or
replies to / resolves them through the repository's configured GitHub CLI
(watch-pr.json / WATCH_PR_GH).

  <number|url>        pull request number or URL (required for --list; optional for --reply/--resolve
                      when --repo or the origin remote identifies the repository)
  --repo              OWNER/NAME; default: the origin remote (also --owner OWNER --repo NAME)
  --list              list unresolved review threads, resolved threads with new replies, and
                      unaddressed PR comments (default with a PR)
  --all               with --list, include resolved threads and all PR comments as well
  --json              with --list, print structured JSON
  --reply THREAD_ID   post a reply to this inline review thread (requires --body-file)
  --body-file PATH    UTF-8 file containing the reply body (use "-" to read stdin)
  --resolve ID        resolve an inline review thread (PRRT_...) or minimize a PR comment
                      (IC_...) as resolved

  --batch FILE        apply ordered { id, body?, bodyFile?, resolve?, expectedLatestCommentId? }
                      items and print a JSON receipt; use "-" for stdin
  --patch-body FILE   apply ordered { oldText, newText, all? } edits to the PR description;
                      use "-" for stdin

Exit: 0 success, 7 GitHub query failed or a batch item could not be completed,
64 usage, invalid patch, or configuration error.
`;

const REPLY_MUTATION = `mutation($threadId:ID!,$body:String!){
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){
    comment{id fullDatabaseId url createdAt author{login}}
  }
}`;

const RESOLVE_MUTATION = `mutation($threadId:ID!){
  resolveReviewThread(input:{threadId:$threadId}){
    thread{id isResolved}
  }
}`;

const MINIMIZE_MUTATION = `mutation($subjectId:ID!){
  minimizeComment(input:{subjectId:$subjectId,classifier:RESOLVED}){
    minimizedComment{isMinimized}
  }
}`;

const DISPOSITION_TARGET = `query($id:ID!){
  node(id:$id){
    ... on PullRequestReviewThread{
      pullRequest{number repository{nameWithOwner}}
      root:comments(first:1){nodes{id}}
      latest:comments(last:2){nodes{id}}
    }
    ... on IssueComment{pullRequest{number repository{nameWithOwner}}}
  }
}`;
const PR_BODY = `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){id body}}
}`;
const UPDATE_PR_BODY = `mutation($id:ID!,$body:String!){
  updatePullRequest(input:{pullRequestId:$id,body:$body}){pullRequest{id body}}
}`;

class UsageError extends Error {}
class DispositionRefusal extends Error {}

function readText(path, option) {
  try {
    return readFileSync(path === "-" ? 0 : path, "utf8");
  } catch (error) {
    throw new UsageError(`cannot read ${option} "${path}": ${error.message}`);
  }
}

function readBodyFile(path) {
  const content = readText(path, "--body-file");
  if (!content.trim()) throw new UsageError("--body-file must not be empty");
  return content;
}

function readItems(path, option, key) {
  const content = readText(path, option);
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new UsageError(`${option} requires valid JSON: ${error.message}`);
  }
  const items = Array.isArray(parsed) ? parsed : parsed?.[key];
  if (!Array.isArray(items) || items.length === 0) {
    throw new UsageError(`${option} requires a non-empty array or an object with a "${key}" array`);
  }
  return items;
}

function readBatch(path) {
  return readItems(path, "--batch", "items").map((item, index) => {
    const { id, body, bodyFile, resolve, expectedLatestCommentId } = item ?? {};
    const inline = typeof id === "string" && /^PRRT_[\w-]+$/.test(id);
    const reply = body !== undefined || bodyFile !== undefined;
    if (
      (!inline && !(typeof id === "string" && /^IC_[\w-]+$/.test(id))) ||
      (!reply && resolve !== true) ||
      (resolve !== undefined && typeof resolve !== "boolean") ||
      (reply && !inline) ||
      (body !== undefined && (typeof body !== "string" || !body.trim() || bodyFile !== undefined)) ||
      (bodyFile !== undefined && (typeof bodyFile !== "string" || !bodyFile || bodyFile === "-")) ||
      (expectedLatestCommentId !== undefined &&
        (!inline || typeof expectedLatestCommentId !== "string" || !expectedLatestCommentId))
    ) {
      throw new UsageError(`invalid --batch item ${index + 1}: need a PRRT_ or IC_ id and a valid reply or resolve action`);
    }
    return { id, inline, body: bodyFile === undefined ? body : readBodyFile(bodyFile), resolve, expectedLatestCommentId };
  });
}

function readEdits(path) {
  return readItems(path, "--patch-body", "edits").map((edit, index) => {
    const { oldText, newText, all } = edit ?? {};
    if (typeof oldText !== "string" || !oldText || typeof newText !== "string" ||
        (all !== undefined && typeof all !== "boolean")) {
      throw new UsageError(`invalid --patch-body edit ${index + 1}: need non-empty oldText, string newText, and optional boolean all`);
    }
    return { oldText, newText, all };
  });
}

async function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        owner: { type: "string" },
        pr: { type: "string" },
        list: { type: "boolean", default: false },
        all: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        reply: { type: "string" },
        "body-file": { type: "string" },
        resolve: { type: "string" },
        batch: { type: "string" },
        "patch-body": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  if (values.help) return null;
  if (positionals.length > 1) throw new UsageError("name at most one pull request");
  if (positionals.length && values.pr !== undefined) throw new UsageError("name the pull request once");
  const target = positionals[0] ?? values.pr;

  const replyId = values.reply?.trim();
  const resolveId = values.resolve?.trim();
  if (values.reply !== undefined && !replyId) throw new UsageError("--reply requires a non-empty thread ID");
  if (values.resolve !== undefined && !resolveId) throw new UsageError("--resolve requires a non-empty thread ID");
  if (replyId && !values["body-file"]) throw new UsageError("--reply requires --body-file <path>");
  if (!replyId && values["body-file"] !== undefined) throw new UsageError("--body-file can only be used with --reply");

  const batchFile = values.batch;
  const patchFile = values["patch-body"];
  if ((batchFile !== undefined || patchFile !== undefined) &&
      (replyId || resolveId || values.list || values.all ||
      (batchFile !== undefined && patchFile !== undefined))) {
    throw new UsageError("use --batch or --patch-body on its own");
  }
  if (patchFile !== undefined && target === undefined) {
    throw new UsageError("--patch-body requires a pull request number or URL");
  }
  const hasMutation = Boolean(replyId || resolveId || batchFile !== undefined || patchFile !== undefined);
  const doList = values.list || (!hasMutation && target !== undefined);
  if (!doList && !hasMutation) {
    throw new UsageError("specify a pull request or an action: --reply, --resolve, --batch, or --patch-body");
  }
  if (doList && target === undefined) throw new UsageError("--list requires a pull request number or URL");

  let pr = null;
  let repoTarget = null;
  if (target !== undefined) {
    const resolved = await parsePrTarget(target, { owner: values.owner, repo: values.repo });
    if (resolved.error) throw new UsageError(resolved.error);
    pr = resolved.pr;
    repoTarget = { owner: pr.owner, repo: pr.repo };
  } else {
    repoTarget = await resolveRepo({ owner: values.owner, repo: values.repo });
    if (!repoTarget) throw new UsageError("name the repository: --repo OWNER/NAME");
  }

  return {
    pr,
    repo: repoTarget,
    list: doList,
    all: values.all,
    json: values.json,
    replyId: replyId ?? null,
    bodyFile: values["body-file"] ?? null,
    resolveId: resolveId ?? null,
    batch: batchFile === undefined ? null : readBatch(batchFile),
    edits: patchFile === undefined ? null : readEdits(patchFile),
  };
}

/** Posts a reply to one review thread via GraphQL. */
export async function replyToThread(client, threadId, body) {
  const result = await client.graphql(REPLY_MUTATION, { threadId, body }, { cliOnly: true });
  const comment = result?.data?.addPullRequestReviewThreadReply?.comment;
  if (!comment) throw new QueryError(`GitHub returned no comment when replying to thread ${threadId}`);
  return comment;
}

/** Marks one review thread (`PRRT_...`) resolved or minimizes a PR comment (`IC_...`) as RESOLVED. */
export async function resolveThread(client, targetId) {
  if (targetId.startsWith("IC_")) {
    const result = await client.graphql(MINIMIZE_MUTATION, { subjectId: targetId }, { cliOnly: true });
    const comment = result?.data?.minimizeComment?.minimizedComment;
    if (!comment || !comment.isMinimized) {
      throw new QueryError(`GitHub did not confirm minimizing comment ${targetId}`);
    }
    return comment;
  }
  const result = await client.graphql(RESOLVE_MUTATION, { threadId: targetId }, { cliOnly: true });
  const thread = result?.data?.resolveReviewThread?.thread;
  if (!thread || !thread.isResolved) {
    throw new QueryError(`GitHub did not confirm resolution of thread ${targetId}`);
  }
  return thread;
}

async function patchBody(client, pr, edits) {
  const result = await client.graphql(PR_BODY, pr);
  const current = result?.data?.repository?.pullRequest;
  if (!current?.id || (current.body !== null && typeof current.body !== "string")) {
    throw new QueryError("GitHub returned no pull request description");
  }
  const original = current.body ?? "";
  let body = original;
  for (const [index, { oldText, newText, all }] of edits.entries()) {
    const first = body.indexOf(oldText);
    if (first < 0) throw new UsageError(`--patch-body edit ${index + 1}: oldText was not found`);
    if (!all && first !== body.lastIndexOf(oldText)) {
      throw new UsageError(`--patch-body edit ${index + 1}: oldText matches more than once; use a unique anchor or set all: true`);
    }
    body = body.replaceAll(oldText, () => newText);
  }
  if (body === original) return false;

  const updated = await client.json(["api", "graphql", "--input", "-"], {
    input: JSON.stringify({ query: UPDATE_PR_BODY, variables: { id: current.id, body } }),
    allowAuthRetry: false,
  });
  if (updated?.data?.updatePullRequest?.pullRequest?.body !== body) {
    throw new QueryError("GitHub did not confirm the new PR description; inspect it before retrying");
  }
  return true;
}

async function dispositionTarget(client, id, options) {
  const result = await client.graphql(DISPOSITION_TARGET, { id });
  const target = result?.data?.node;
  const repo = `${options.repo.owner}/${options.repo.repo}`.toLowerCase();
  if (target?.pullRequest?.repository?.nameWithOwner?.toLowerCase() !== repo ||
      (options.pr && target.pullRequest.number !== options.pr.number)) {
    throw new DispositionRefusal(`${id} is not on the selected ${options.pr ? "pull request" : "repository"}`);
  }
  return target;
}

async function runBatch(client, options) {
  const receipts = [];
  let halted = false;
  for (const [index, item] of options.batch.entries()) {
    const { id, body, resolve, expectedLatestCommentId, inline } = item;
    const receipt = { item: index + 1, id, status: "ok" };
    receipts.push(receipt);
    if (halted) {
      receipt.status = "notAttempted";
      continue;
    }
    let inFlight = null;
    try {
      const target = await dispositionTarget(client, id, options);
      const latestId = target.latest?.nodes?.at(-1)?.id;
      const expected = expectedLatestCommentId ?? (inline && resolve ? target.root?.nodes?.[0]?.id : undefined);
      if ((inline && resolve && !expected) || (expected !== undefined && latestId !== expected)) {
        throw new DispositionRefusal(`latest comment is ${latestId ?? "unknown"}; inspect the thread and supply expectedLatestCommentId`);
      }
      if (body !== undefined) {
        inFlight = "reply";
        const comment = await replyToThread(client, id, body);
        receipt.reply = { id: comment.id, url: comment.url ?? null };
        inFlight = null;
        if (resolve) {
          // Check the comment directly before our reply as well as the latest comment.
          const nodes = (await dispositionTarget(client, id, options)).latest?.nodes;
          if (!comment.id || nodes?.at(-2)?.id !== latestId || nodes?.at(-1)?.id !== comment.id) {
            throw new DispositionRefusal("thread changed while replying; inspect it before resolving");
          }
        }
      }
      if (resolve) {
        inFlight = inline ? "resolve" : "minimize";
        await resolveThread(client, id);
        receipt[inFlight === "resolve" ? "resolved" : "minimized"] = true;
      }
    } catch (error) {
      if (!(error instanceof QueryError || error instanceof DispositionRefusal)) throw error;
      if (receipt.reply) {
        receipt.status = "partial";
        receipt.resolved = false;
      } else {
        receipt.status = inFlight ? "uncertain" : "blocked";
      }
      if (inFlight) receipt.uncertainAction = inFlight;
      receipt.error = error.rateLimit ? formatRateLimit(error.rateLimit) : error.message;
      halted = error instanceof QueryError;
    }
  }
  process.stdout.write(`${JSON.stringify({ items: receipts }, null, 2)}\n`);
  return receipts.every((receipt) => receipt.status === "ok") ? 0 : EXIT.queryFailed;
}

async function main(argv, env) {
  const options = await parse(argv);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const body = options.replyId ? readBodyFile(options.bodyFile) : null;
  const settingsPath = configPath(env);
  const settings = settingsFor(loadConfig(settingsPath), options.repo.owner, options.repo.repo);
  const { executable, source } = resolveGitHubCli(settings, { env, settingsPath });
  const client = createGhClient(executable, { env });
  const github = createGitHub(client);

  try {
    if (options.batch) return await runBatch(client, options);
    if (options.edits) {
      const changed = await patchBody(client, options.pr, options.edits);
      process.stdout.write(`${changed ? "updated" : "unchanged"}: https://github.com/${options.pr.owner}/${options.pr.repo}/pull/${options.pr.number}\n`);
    }
    if (options.replyId) {
      const comment = await replyToThread(client, options.replyId, body);
      process.stdout.write(`replied: ${options.replyId} -> ${comment.url ?? comment.id}\n`);
    }
    if (options.resolveId) {
      await resolveThread(client, options.resolveId);
      process.stdout.write(`resolved: ${options.resolveId}\n`);
    }
    if (options.list) {
      const facts = await github.pullRequest(options.pr);
      const textReviewerRules = settings.reviewers.filter((rule) => rule.check === undefined);
      const threadState = actionableThreads(facts.allThreads, { prAuthor: facts.author ?? null });
      const unaddressedComments = unaddressedIssueComments(facts.issueComments ?? [], {
        prAuthor: facts.author ?? null,
        textReviewerRules,
      });
      const threads = options.all ? facts.allThreads : threadState.all;
      const comments = options.all ? (facts.issueComments ?? []) : unaddressedComments;
      if (options.json) {
        process.stdout.write(`${JSON.stringify({
          pr: facts.url,
          head: facts.head,
          unresolvedCount: threadState.unresolved.length,
          resurfacedCount: threadState.resurfaced.length,
          unaddressedCommentCount: unaddressedComments.length,
          threads,
          comments,
        }, null, 2)}\n`);
      } else {
        process.stdout.write(formatThreadList({
          url: facts.url,
          head: facts.head,
          threads,
          comments,
          includeResolved: options.all,
          unresolvedCount: threadState.unresolved.length,
          resurfacedCount: threadState.resurfaced.length,
        }));
      }
    }
    return 0;
  } catch (error) {
    if (!(error instanceof QueryError)) throw error;
    const reason = error.rateLimit ? formatRateLimit(error.rateLimit) : error.message;
    process.stderr.write([
      `pr-threads: GitHub query failed: ${reason}`,
      `github cli: ${executable} (${source})`,
    ].join("\n").concat("\n"));
    return EXIT.queryFailed;
  } finally {
    client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof ConfigError)) throw error;
    process.stderr.write(`pr-threads: ${error.message}\n${error instanceof UsageError ? USAGE : ""}`);
    process.exitCode = EXIT.usage;
  }
}
