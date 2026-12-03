#!/usr/bin/env node
// Waits until one pull request is ready to merge or blocked, then prints a
// short verdict as the last output. See ../SKILL.md for the verdict and exit codes.

import { parseArgs } from "node:util";
import {
  DEFAULT_INTERVAL_SECONDS,
  MAX_QUERY_FAILURES,
  QueryError,
  clampInterval,
  createGhClient,
  createRateLimitBackoff,
  readTogether,
  waitUntilElapsed,
} from "./gh-client.mjs";
import { createGitHub } from "./github.mjs";
import {
  ConfigError,
  configPath,
  loadConfig,
  parsePrTarget,
  resolveGitHubCli,
  settingsFor,
} from "./repo-config.mjs";
import { EXIT, assess, expectedChecks, render, reviewerStates, stillWaiting, verdictFields } from "./verdict.mjs";

const USAGE = `Usage: watch-pr.mjs <number|url> [--repo OWNER/NAME] [--timeout SECONDS] [--interval SECONDS] [--sha SHA] [--required-checks-only] [--once]
       watch-pr.mjs --once [--json] <number|url> [<number|url> ...]

Waits until the pull request is ready to merge or blocked. The last output is the verdict.

  <number|url>            pull request number or URL (also --pr NUMBER)
  --repo                  OWNER/NAME; default: the origin remote (also --owner OWNER --repo NAME)
  --timeout               give up after this many seconds; default 3600, 0 waits without limit
  --interval              seconds between ordinary polls; default 60, minimum 30 (lower values clamp to 30)
  --sha                   evaluate only once the pull request head is this commit, full or short
  --required-checks-only  treat non-required checks as optional when pending or cancelled
                          (requires branch protection or rulesets to declare required checks)
  --once                  print the current verdict and exit; multiple PRs print one line each
  --json                  with --once, print a verdict object (array for multiple PRs)

Exit: 0 ready or merged, 2 merge conflicts, 3 unresolved or re-surfaced review threads or unaddressed PR comments,
4 failed checks, 5 still waiting (timeout, --once, or a head that has not reached --sha), 6 draft,
closed, changes requested, approval required or behind base, 7 GitHub query failed, 8 a required
reviewer did not sign off, 9 unknown, 64 usage.
`;

class UsageError extends Error {}

function seconds(name, value, { zero }) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (parsed === 0 && !zero)) {
    throw new UsageError(`--${name} must be a number ${zero ? "of at least 0" : "greater than 0"}`);
  }
  return parsed;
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
        timeout: { type: "string", default: "3600" },
        interval: { type: "string", default: String(DEFAULT_INTERVAL_SECONDS) },
        sha: { type: "string" },
        "required-checks-only": { type: "boolean", default: false },
        once: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  if (values.help) return null;
  if (positionals.length > 1 && !values.once) throw new UsageError("name one pull request when polling; multiple PRs require --once");
  if (values.json && !values.once) throw new UsageError("--json requires --once");
  if (positionals.length && values.pr !== undefined) throw new UsageError("name the pull request once");
  const targets = values.pr === undefined ? positionals : [values.pr];
  if (targets.length === 0) throw new UsageError("name the pull request: a number or a URL");
  const prs = [];
  for (const target of targets) {
    const resolved = await parsePrTarget(target, { owner: values.owner, repo: values.repo });
    if (resolved.error) throw new UsageError(resolved.error);
    prs.push(resolved.pr);
  }
  const sha = values.sha?.toLowerCase();
  if (sha !== undefined && !/^[0-9a-f]{7,40}$/.test(sha)) {
    throw new UsageError(`--sha must be the 7 to 40 hex digits of a commit, not: ${values.sha}`);
  }
  return {
    prs,
    timeout: seconds("timeout", values.timeout, { zero: true }),
    interval: clampInterval(seconds("interval", values.interval, { zero: false })),
    sha,
    requiredChecksOnly: values["required-checks-only"],
    once: values.once,
    json: values.json,
  };
}

async function main(argv, env) {
  const options = await parse(argv);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const settingsPath = configPath(env);
  const config = loadConfig(settingsPath);
  const results = [];
  for (const pr of options.prs) {
    const settings = settingsFor(config, pr.owner, pr.repo);
    results.push(await watch(pr, options, { settingsPath, settings, env }));
  }
  if (options.json) {
    const verdicts = results.map((result) => result.fields);
    process.stdout.write(`${JSON.stringify(verdicts.length === 1 ? verdicts[0] : verdicts, null, 2)}\n`);
  } else if (results.length === 1) {
    process.stdout.write(results[0].text);
  } else {
    for (const { fields } of results) {
      process.stdout.write(`${fields.pr}  ${fields.verdict}${fields.head ? ` (${fields.head.slice(0, 7)})` : ""}\n`);
    }
  }
  return Math.max(...results.map(({ fields }) => fields.exitCode));
}

async function watch(pr, { timeout, interval, sha, requiredChecksOnly, once }, { settingsPath, settings, env }) {
  const { executable, source } = resolveGitHubCli(settings, { env, settingsPath });
  const client = createGhClient(executable, { env });
  const github = createGitHub(client);
  const reviewerChecks = settings.reviewers.map((rule) => rule.check).filter(Boolean);
  const optionalChecks = settings.optionalChecks ?? [];
  const textReviewerRules = settings.reviewers.filter((rule) => rule.check === undefined);
  const needsTexts = textReviewerRules.length > 0;
  const empty = { workflows: [], required: [], missingWorkflows: [], missingRequired: [], undetermined: [], unreadable: [] };
  const workflowFiles = new Map();
  const requiredChecks = new Map();
  const headFirstSeenAt = new Map();
  const cached = (cache, key, read) => {
    if (!cache.has(key)) cache.set(key, read().catch((error) => { cache.delete(key); throw error; }));
    return cache.get(key);
  };
  let startHead = null;
  let initialObservedHead = null;
  let supersededShaMove = null;
  let activeMergeQueue = null;
  // With --sha, GitHub can still report the head before the push for a few
  // seconds; nothing is judged until the requested commit is the head.
  let headReached = sha === undefined;
  const shortSha = sha === undefined ? "" : sha.slice(0, 7);
  const started = performance.now() / 1000;
  const elapsed = () => performance.now() / 1000 - started;
  const remaining = () => timeout > 0 ? Math.max(0, timeout - elapsed()) : Infinity;
  const timedOut = () => remaining() === 0;

  async function observe() {
    const facts = await github.pullRequest(pr);
    const view = {
      pr,
      startHead,
      configPath: settingsPath,
      mergeWithoutApproval: settings.mergeWithoutApproval,
      reviewerChecks,
      optionalChecks,
      textReviewerRules,
      requiredChecksOnly,
      facts,
      checks: [],
      queueChecks: [],
      ejectedMergeQueue: null,
      expected: empty,
      reviewers: [],
    };
    if (facts.state !== "OPEN") return view;
    if (!headReached) {
      if (facts.head.startsWith(sha)) {
        headReached = true;
      } else if (initialObservedHead === null || facts.head === initialObservedHead) {
        initialObservedHead ??= facts.head;
        return { ...view, waitingForHead: true };
      } else {
        headReached = true;
        supersededShaMove = { from: initialObservedHead, to: facts.head };
        startHead ??= initialObservedHead;
      }
    }
    view.startHead = startHead ??= facts.head;
    const nowElapsed = elapsed();
    if (!headFirstSeenAt.has(facts.head)) headFirstSeenAt.set(facts.head, nowElapsed);
    const elapsedOnHead = Math.max(0, nowElapsed - headFirstSeenAt.get(facts.head));

    let ejectedMergeQueue = null;
    if (facts.mergeQueue) {
      activeMergeQueue = { ...facts.mergeQueue, prHead: facts.head };
    } else if (activeMergeQueue && activeMergeQueue.prHead === facts.head) {
      ejectedMergeQueue = activeMergeQueue;
    } else if (activeMergeQueue && activeMergeQueue.prHead !== facts.head) {
      activeMergeQueue = null;
    }
    view.ejectedMergeQueue = ejectedMergeQueue;

    const queueHeadToInspect =
      facts.mergeQueue?.state === "UNMERGEABLE"
        ? facts.mergeQueue.headCommit
        : ejectedMergeQueue?.headCommit ?? null;
    const [{ checks, runs }, files, required, texts, queueCheckResult] = await readTogether([
      github.commitChecks(pr, facts.head),
      cached(workflowFiles, facts.head, () => github.workflowFiles(pr, facts.head)),
      cached(requiredChecks, facts.baseRef, () => github.requiredChecks(pr, facts.baseRef)),
      needsTexts ? github.reviewTexts(pr) : [],
      queueHeadToInspect && queueHeadToInspect !== facts.head
        ? github.commitChecks(pr, queueHeadToInspect).catch((error) => {
            if (error instanceof QueryError && (error.status === 404 || error.status === 422)) {
              return { checks: [] };
            }
            throw error;
          })
        : Promise.resolve({ checks: [] }),
    ]);
    view.checks = checks;
    view.queueChecks = queueCheckResult.checks;
    view.expected = expectedChecks({ files, baseRef: facts.baseRef, runs, required, checks });
    view.reviewers = reviewerStates(settings.reviewers, {
      head: facts.head,
      baseRef: facts.baseRef,
      checks,
      texts,
      elapsedOnHead,
      isDraft: facts.isDraft,
    });
    return view;
  }

  const sleep = (deadline = elapsed() + interval) => waitUntilElapsed(deadline, { elapsed, remaining });
  const log = (text) => process.stdout.write(`${new Date().toISOString()} ${text}\n`);
  const HEARTBEAT_SECONDS = 300;
  function queryBlocked(exitCode, reason) {
    const outcome = { kind: "blocked", exitCode, reason };
    const url = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;
    const verdict = `BLOCKED: ${reason}`;
    return {
      fields: { ...outcome, verdict, pr: url, githubCli: { executable, source } },
      text: `${verdict}\npr: ${url}\ngithub cli: ${executable} (${source})\n`,
    };
  }
  const backoff = createRateLimitBackoff({ interval, maxFailures: MAX_QUERY_FAILURES });
  const seen = new Set();
  let progress = null;
  let lastProgressAt = 0;
  function logProgress(line) {
    const now = elapsed();
    if (line !== progress) {
      log(line);
      progress = line;
      lastProgressAt = now;
    } else if (now - lastProgressAt >= HEARTBEAT_SECONDS) {
      log(`${line} (${Math.floor(now)} s elapsed)`);
      lastProgressAt = now;
    }
  }
  try {
    for (;;) {
      let view;
      let outcome;
      try {
        view = await observe();
        if (supersededShaMove) {
          const { from, to } = supersededShaMove;
          supersededShaMove = null;
          log(`head moved from ${from.slice(0, 7)} to ${to.slice(0, 7)} while waiting for ${shortSha}; following ${to.slice(0, 7)}`);
          progress = null;
        }
        if (view.waitingForHead) {
          if (once || timedOut()) {
            const outcome = stillWaiting([`the head to reach ${shortSha}`], once ? "not ready" : `timed out after ${timeout} s`);
            const fields = { ...verdictFields(view, outcome), expectedHead: sha };
            return { fields, text: `${fields.verdict}\npr: ${fields.pr}\n` };
          }
          const line = `waiting for the head to reach ${shortSha}: now ${view.facts.head.slice(0, 7)}`;
          logProgress(line);
          backoff.reset();
          await sleep();
          continue;
        }
        outcome = assess(view, { firstLook: !once && !seen.has(view.facts.head) });
        // A push during the reads would make READY describe a commit that is no longer the head.
        if (outcome.kind === "ready" && (await github.head(pr)) !== view.facts.head) continue;
        seen.add(view.facts.head);
        backoff.reset();
      } catch (error) {
        if (!(error instanceof QueryError)) throw error;
        if (error.rateLimit) {
          const decision = backoff.onRateLimit(error.rateLimit, { once, timedOut: timedOut(), timeout });
          if (decision.action === "abort") {
            return queryBlocked(EXIT[decision.kind], decision.message);
          }
          const wake = elapsed() + decision.waitSeconds;
          log(`${decision.description}; ${decision.waitSeconds >= remaining() ? "waiting for the watch timeout" : `next poll in ${Math.ceil(decision.waitSeconds)} s`}`);
          await waitUntilElapsed(wake, { elapsed, remaining });
          if (timedOut()) {
            return queryBlocked(EXIT.timeout, `timed out after ${timeout} s; ${decision.description}`);
          }
          continue;
        }
        const decision = backoff.onFailure(error, { once, timedOut: timedOut(), timeout });
        if (decision.action === "abort") {
          return queryBlocked(EXIT[decision.kind], decision.message);
        }
        log(`retry ${decision.failures}/${decision.maxFailures}: ${error.message}`);
        await sleep();
        continue;
      }
      if (outcome.kind === "waiting" && (once || timedOut())) {
        outcome = stillWaiting(outcome.waiting, once ? "not ready" : `timed out after ${timeout} s`);
      }
      if (outcome.kind !== "waiting") {
        const fields = verdictFields(view, outcome);
        return { fields, text: render(fields, view) };
      }
      const line = `waiting on ${view.facts.head.slice(0, 7)}: ${outcome.waiting.join("; ")}`;
      logProgress(line);
      let wake = elapsed() + interval;
      const pendingTextDeadlines = view.reviewers
        .filter((reviewer) => reviewer.state === "pending" && reviewer.timeoutSeconds !== undefined)
        .map((reviewer) => (headFirstSeenAt.get(view.facts.head) ?? elapsed()) + reviewer.timeoutSeconds);
      if (pendingTextDeadlines.length && outcome.waiting.length === pendingTextDeadlines.length) {
        const capWake = Math.max(...pendingTextDeadlines);
        if (capWake > elapsed()) wake = Math.min(wake, capWake);
      }
      await sleep(wake);
    }
  } finally {
    client.close();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2), process.env);
} catch (error) {
  if (!(error instanceof UsageError) && !(error instanceof ConfigError)) throw error;
  process.stderr.write(`watch-pr: ${error.message}\n${error instanceof UsageError ? USAGE : ""}`);
  process.exitCode = EXIT.usage;
}
