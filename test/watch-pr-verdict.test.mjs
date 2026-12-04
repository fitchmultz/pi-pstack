// The watch-pr skill's watcher, run as agents run it: the real script, a
// configuration file, and a GitHub CLI executable on PATH. The CLI is the
// offline fixture; every scenario below replays GitHub API bodies.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classifyWorkflow } from "../skills/watch-pr/scripts/triggers.mjs";

const script = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-pr.mjs", import.meta.url));
const threadsScript = fileURLToPath(new URL("../skills/watch-pr/scripts/pr-threads.mjs", import.meta.url));
const fastClock = new URL("./fixtures/fast-clock.mjs", import.meta.url).href;
const fixture = readFileSync(new URL("./fixtures/watch-pr-verdict-gh.mjs", import.meta.url), "utf8");

const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
const OLD = "11a9aa048330dd5d4ea528e1884db45fcc7054b1";
const DURABLE = "Pi Durable Review";
const CURSOR = "Cursor Automation: PR Bug Review - Maintained Repos";
const CONFIG = {
  "*": { gh: "gh-personal" },
  fitchmultz: { reviewers: [{ name: DURABLE, check: DURABLE }, { name: "Cursor automation", check: CURSOR }] },
  acme: {
    gh: "gh-work",
    reviewers: [{
      name: "Greptile", author: "greptile-apps[bot]", verdict: "Confidence Score: (\\d+/\\d+)",
      pass: "5/5", commit: "/commit/([0-9a-f]{40})",
    }],
  },
  "acme/app": { mergeWithoutApproval: true, reviewers: [{ name: "Review bot", check: "Review bot" }] },
};

// The `on:` sections of fitchmultz/pi's workflows on 2026-11-10 (paths shortened).
const PI_WORKFLOWS = {
  "ci.yml": "name: CI\n\non:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n  workflow_dispatch:\n\njobs: {}\n",
  "nix.yml": "name: Nix\n\n# Release tags are built exactly as tagged.\non:\n  push:\n    tags:\n      - 'v*.*.*'\n  pull_request:\n    branches: [main]\n    paths:\n      - 'flake.nix'\n      - 'nix/**'\n  workflow_run:\n    workflows: [CI]\n\njobs: {}\n",
  "env.yml": "name: Environments\non:\n  push:\n    branches: [main, \"durable-env-*\"]\n    paths: [\"packages/env/**\"]\n  pull_request:\n    branches: [main]\n    paths: [\"packages/env/**\", \".github/workflows/env.yml\"]\n  workflow_dispatch:\n\njobs: {}\n",
  "pr-gate.yml": "name: PR Gate\n\non:\n  pull_request_target:\n    types: [opened]\n\njobs: {}\n",
  "npm-audit.yml": "name: npm audit\n\non:\n  schedule:\n    - cron: '37 7 * * *'\n  workflow_dispatch:\n\njobs: {}\n",
};

let nextId = 1;
const check = (name, conclusion, suite = nextId, status) => ({
  id: nextId++, name, status: status ?? (conclusion === null ? "in_progress" : "completed"), conclusion,
  details_url: `https://example.test/${encodeURIComponent(name)}`, check_suite: { id: suite }, app: { slug: "app" },
});
const open = (overrides = {}) => ({
  url: "https://github.com/fitchmultz/pi/pull/418", state: "OPEN", isDraft: false, mergedAt: null,
  mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null, headRefOid: HEAD, baseRefName: "main",
  mergeCommit: null, ...overrides,
});
const thread = (path, line, body) => ({
  id: `PRRT_${nextId++}`,
  isResolved: false,
  path,
  line,
  originalLine: line,
  comments: { nodes: [{ id: `PRRC_${nextId++}`, author: { login: "cursor" }, body }] },
});
const richThread = ({
  id = "PRRT_thread_1",
  isResolved = false,
  isOutdated = false,
  path = "src/app.ts",
  line = 42,
  originalLine = line,
  comments = [],
} = {}) => ({
  id,
  isResolved,
  isOutdated,
  path,
  line,
  originalLine,
  comments: { nodes: comments },
});
const reviewersPassed = () => [check(DURABLE, "success"), check(CURSOR, "success")];
const CI_SUITE = 116071010177;
const ciJobs = (last) => [
  check("build-check", "success", CI_SUITE), check("test (coding-agent)", "success", CI_SUITE),
  check("macos-restart-background", last, CI_SUITE),
];
const CI_RUN = "https://github.com/fitchmultz/pi/actions/runs/42858443183";
const ciRun = (event, conclusion = "success") => ({
  id: 42858443183, path: ".github/workflows/ci.yml", event, check_suite_id: CI_SUITE,
  status: conclusion === null ? "in_progress" : "completed", conclusion, html_url: CI_RUN,
});

/** Runs the watcher against a scenario. `gh` records which executable ran each read. */
function watch(polls, { args = ["--once"], repo = "fitchmultz/pi", config = CONFIG, env = {}, fail, fastClock: useFastClock = true } = {}) {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-verdict-"));
  try {
    for (const name of ["gh", "gh-personal", "gh-work", "gh-other"]) {
      writeFileSync(join(temp, name), `#!${process.execPath}\n${fixture}`, { mode: 0o755 });
    }
    const scenario = join(temp, "scenario.json");
    const log = join(temp, "calls.ndjson");
    const sleepLog = join(temp, "sleeps.txt");
    const configFile = join(temp, "watch-pr.json");
    writeFileSync(scenario, JSON.stringify({ polls, fail }));
    writeFileSync(log, "");
    writeFileSync(sleepLog, "");
    if (config !== null) writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
    const nodeArgs = useFastClock ? ["--import", fastClock, script, "418", "--repo", repo, ...args] : [script, "418", "--repo", repo, ...args];
    const result = spawnSync(process.execPath, nodeArgs, {
      encoding: "utf8",
      env: {
        PATH: `${temp}:${process.env.PATH}`, WATCH_PR_CONFIG: configFile,
        WATCH_PR_SCENARIO: scenario, WATCH_PR_FIXTURE_LOG: log,
        ...(useFastClock ? { WATCH_PR_SLEEP_LOG: sleepLog } : {}),
        ...env,
      },
    });
    const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    const sleeps = readFileSync(sleepLog, "utf8").trim().split("\n").filter(Boolean).map(Number);
    return {
      code: result.status,
      out: result.stdout,
      err: result.stderr,
      lines: result.stdout.trimEnd().split("\n"),
      gh: [...new Set(calls.map((call) => basename(call.program)))],
      calls,
      sleeps,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Runs `pr-threads.mjs` against the offline GitHub CLI fixture. */
function runThreads(polls, { args = [], config = CONFIG, env = {}, fail, bodyFileContent, input, inputFile } = {}) {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-threads-"));
  try {
    for (const name of ["gh", "gh-personal", "gh-work", "gh-other"]) {
      writeFileSync(join(temp, name), `#!${process.execPath}\n${fixture}`, { mode: 0o755 });
    }
    const scenario = join(temp, "scenario.json");
    const log = join(temp, "calls.ndjson");
    const configFile = join(temp, "watch-pr.json");
    writeFileSync(scenario, JSON.stringify({ polls, fail }));
    writeFileSync(log, "");
    if (config !== null) writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
    let resolvedArgs = args;
    if (bodyFileContent !== undefined) {
      const bodyFile = join(temp, "reply.md");
      writeFileSync(bodyFile, bodyFileContent);
      resolvedArgs = args.map((arg) => (arg === "$BODY_FILE" ? bodyFile : arg));
    }
    if (inputFile !== undefined) {
      const file = join(temp, "input.json");
      writeFileSync(file, JSON.stringify(inputFile).replaceAll("$BODY_FILE", join(temp, "reply.md")));
      resolvedArgs = resolvedArgs.map((arg) => (arg === "$INPUT_FILE" ? file : arg));
    }
    const result = spawnSync(process.execPath, [threadsScript, ...resolvedArgs], {
      encoding: "utf8",
      input: input === undefined ? undefined : JSON.stringify(input),
      env: {
        PATH: `${temp}:${process.env.PATH}`, WATCH_PR_CONFIG: configFile,
        WATCH_PR_SCENARIO: scenario, WATCH_PR_FIXTURE_LOG: log, ...env,
      },
    });
    const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    return {
      code: result.status,
      out: result.stdout,
      err: result.stderr,
      lines: result.stdout.trimEnd().split("\n"),
      gh: [...new Set(calls.map((call) => basename(call.program)))],
      calls,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
/** The verdict block: everything after the timestamped progress lines. */
const verdict = (result) => result.lines.filter((line) => !/^\d{4}-\d\d-\d\dT/.test(line));

test("--once reports each PR through its own GitHub CLI and returns the highest blocking code", () => {
  const first = { pullRequest: open(), checkRuns: [...reviewersPassed(), ...ciJobs("failure")] };
  const secondUrl = "https://github.com/acme/app/pull/197";
  const second = { pullRequest: open({ url: secondUrl, state: "MERGED", mergedAt: "2026-12-03T18:00:00Z" }) };
  const thirdUrl = "https://github.com/acme/app/pull/198";
  const third = { pullRequest: open({ url: thirdUrl, state: "CLOSED" }) };
  const targets = ["--once", secondUrl, thirdUrl];
  const text = watch([first, second, third], { args: targets });
  assert.equal(text.code, 6);
  assert.deepEqual(text.gh, ["gh-personal", "gh-work"]);
  assert.equal(text.lines.length, 3);
  assert.match(text.lines[0], /\/pull\/418 +BLOCKED: 1 check failed/);
  assert.match(text.lines[1], /\/pull\/197 +MERGED/);
  const json = watch([first, second, third], { args: [...targets, "--json"] });
  assert.equal(json.code, text.code, json.err);
  const [failed, merged, closed] = JSON.parse(json.out);
  assert.equal(failed.head, HEAD);
  assert.equal(failed.checks.failed[0].name, "macos-restart-background");
  assert.equal(failed.reviewers[0].name, DURABLE);
  assert.equal(failed.merge.mergeState, "CLEAN");
  assert.equal(merged.mergedAt, second.pullRequest.mergedAt);
  assert.equal(closed.exitCode, 6);
  const single = watch([first], { args: ["--once", "--json"] });
  assert.equal(JSON.parse(single.out).verdict, watch([first]).lines[0]);
  const bothMerged = watch([
    { pullRequest: open({ state: "MERGED" }) }, second,
  ], { args: ["--once", secondUrl] });
  assert.equal(bothMerged.code, 0, bothMerged.err);
  assert.equal(watch([], { args: [secondUrl] }).code, 64);
  assert.equal(watch([], { args: ["--json"] }).code, 64);
});

test("pr-threads --batch preserves order and refuses a reply that arrived during disposition", () => {
  const target = (ids, repo = "acme/app") => ({
    pullRequest: { number: 418, repository: { nameWithOwner: repo } },
    root: { nodes: [{ id: "PRRC_root" }] },
    latest: { nodes: ids.map((id) => ({ id })) },
  });
  const poll = { pullRequest: open(), dispositions: {
    PRRT_fixed: [target(["PRRC_root"]), target(["PRRC_root", "PRRC_reply_1"])],
    PRRT_raced: [target(["PRRC_root"]), target(["PRRC_reviewer", "PRRC_reply_1"])],
    PRRT_stale: [target(["PRRC_root", "PRRC_new"])],
    PRRT_elsewhere: [target(["PRRC_root"], "acme/other")],
    IC_flag: [target([])],
  } };
  const body = "Fixed `foo` without expanding $(whoami).\n";
  const result = runThreads([poll], {
    args: ["--pr", "418", "--repo", "acme/app", "--batch", "$INPUT_FILE"],
    inputFile: { items: [
      { id: "PRRT_fixed", bodyFile: "$BODY_FILE", resolve: true, expectedLatestCommentId: "PRRC_root" },
      { id: "PRRT_raced", body, resolve: true },
      { id: "PRRT_stale", resolve: true, expectedLatestCommentId: "PRRC_root" },
      { id: "PRRT_elsewhere", body },
      { id: "IC_flag", resolve: true },
    ] },
    bodyFileContent: body,
    env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked" },
  });
  assert.equal(result.code, 7, result.err);
  const { items } = JSON.parse(result.out);
  assert.deepEqual(items.map(({ status }) => status), ["ok", "partial", "blocked", "blocked", "ok"]);
  assert.equal(items[0].resolved, true);
  assert.equal(items[1].reply.id, "PRRC_reply_1");
  assert.equal(items[1].resolved, false);
  assert.match(items[1].error, /changed while replying/);
  assert.match(items[2].error, /PRRC_new/);
  assert.match(items[3].error, /not on the selected pull request/);
  assert.equal(items[4].minimized, true);
  assert.deepEqual(result.gh, ["gh-work"]);
  assert.ok(result.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
  const mutations = result.calls.filter(({ argv }) => argv.some((arg) => arg.startsWith("query=mutation")));
  assert.deepEqual(mutations.map(({ argv }) => argv.find((arg) => /^(?:thread|subject)Id=/.test(arg))), [
    "threadId=PRRT_fixed", "threadId=PRRT_fixed", "threadId=PRRT_raced", "subjectId=IC_flag",
  ]);
  assert.ok(mutations[0].argv.includes(`body=${body}`));

  const uncertain = runThreads([{ ...poll, resolveConfirmed: false }], {
    args: ["--repo", "acme/app", "--batch", "-"],
    input: [{ id: "PRRT_fixed", resolve: true }, { id: "IC_flag", resolve: true }],
  });
  assert.equal(uncertain.code, 7);
  assert.deepEqual(JSON.parse(uncertain.out).items.map(({ status, uncertainAction }) => [status, uncertainAction]), [
    ["uncertain", "resolve"], ["notAttempted", undefined],
  ]);
  assert.equal(uncertain.calls.length, 2);
});

test("pr-threads --batch reports a confirmed reply when resolution is unconfirmed", () => {
  const target = (ids) => ({
    pullRequest: { number: 418, repository: { nameWithOwner: "acme/app" } },
    root: { nodes: [{ id: "PRRC_root" }] },
    latest: { nodes: ids.map((id) => ({ id })) },
  });
  const result = runThreads([{
    pullRequest: open(),
    dispositions: { PRRT_fixed: [target(["PRRC_root"]), target(["PRRC_root", "PRRC_reply_1"])] },
    resolveConfirmed: false,
  }], {
    args: ["--repo", "acme/app", "--batch", "-"],
    input: [{ id: "PRRT_fixed", body: "Fixed in the new commit.", resolve: true }, { id: "IC_flag", resolve: true }],
  });
  assert.equal(result.code, 7, result.err);
  const [partial, later] = JSON.parse(result.out).items;
  assert.equal(partial.status, "partial");
  assert.equal(partial.reply.id, "PRRC_reply_1");
  assert.equal(partial.resolved, false);
  assert.equal(partial.uncertainAction, "resolve");
  assert.match(partial.error, /did not confirm resolution/);
  assert.equal(later.status, "notAttempted");
  const mutations = result.calls.flatMap(({ argv }) => argv.filter((arg) => arg.startsWith("query=mutation")));
  assert.equal(mutations.length, 2);
  assert.match(mutations[0], /addPullRequestReviewThreadReply/);
  assert.match(mutations[1], /resolveReviewThread/);
});

test("pr-threads --patch-body sends one literal ordered update only after every anchor validates", () => {
  const body = "## Plan\r\n\r\nUse `old`.\r\nKeep keep.\r\nTail 😀\r\n";
  const pullRequest = open({ id: "PR_example", body });
  const args = ["--pr", "418", "--repo", "acme/app", "--patch-body", "-"];
  const result = runThreads([{ pullRequest }], {
    args,
    input: [
      { oldText: "`old`", newText: "`$(whoami)`" },
      { oldText: "Use ", newText: "Run " },
      { oldText: "keep", newText: "keep $&", all: true },
    ],
  });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.gh, ["gh-work"]);
  assert.equal(result.calls.length, 2);
  assert.deepEqual(result.calls[1].input.variables, {
    id: pullRequest.id, body: "## Plan\r\n\r\nRun `$(whoami)`.\r\nKeep keep $&.\r\nTail 😀\r\n",
  });
  for (const oldText of ["missing", "\r\n"]) {
    const refused = runThreads([{ pullRequest }], {
      args,
      input: [{ oldText: "`old`", newText: "`new`" }, { oldText, newText: "" }],
    });
    assert.equal(refused.code, 64);
    assert.match(refused.err, /edit 2: oldText (was not found|matches more than once)/);
    assert.equal(refused.calls.length, 1);
  }
});

test("pr-threads --patch-body treats null and empty PR descriptions as having no anchors", () => {
  for (const body of [null, ""]) {
    const result = runThreads([{ pullRequest: open({ id: "PR_example", body }) }], {
      args: ["https://github.com/acme/app/pull/418", "--patch-body", "-"],
      input: [{ oldText: "null", newText: "This must not be written." }],
    });
    assert.equal(result.code, 64, result.err);
    assert.match(result.err, /edit 1: oldText was not found/);
    assert.equal(result.calls.length, 1);
  }
});

// fitchmultz/pi#418 on 2026-11-10: GitHub had not created the pull_request run
// of CI. The pull request showed two passed reviewer checks and merge state
// CLEAN for 14 minutes, and a hand-made watcher reported it green.
test("a commit whose CI has not started is never READY", () => {
  const unregistered = { pullRequest: open(), workflows: PI_WORKFLOWS, checkRuns: reviewersPassed() };
  const once = watch([unregistered]);
  assert.equal(once.code, 5);
  assert.equal(once.lines[0], "BLOCKED: not ready; waiting for: no run of 1 workflow (ci.yml)");
  assert.ok(once.lines.includes(`checks on ${HEAD.slice(0, 7)}: 2 passed, 0 failed, 0 pending, 0 skipped`));
  assert.ok(once.lines.includes("expected checks: not registered: no run of 1 workflow (ci.yml)"));

  // CI then ran through workflow_dispatch, which the pull request's own check list does not show.
  const dispatched = (last) => ({ ...unregistered, checkRuns: [...reviewersPassed(), ...ciJobs(last)], runs: [ciRun("workflow_dispatch", last)] });
  const running = watch([dispatched(null)]);
  assert.equal(running.code, 5);
  assert.equal(running.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(running.lines.includes("  pending: macos-restart-background"));

  // No pull_request run exists, so nothing shows whether the path-filtered workflows were skipped.
  const watched = watch([unregistered, dispatched(null), dispatched("success")], { args: ["--interval", "0.05"] });
  assert.equal(watched.code, 9);
  assert.deepEqual(watched.lines.slice(0, 2).map((line) => line.replace(/^\S+ /, "")), [
    `waiting on ${HEAD.slice(0, 7)}: no run of 1 workflow (ci.yml)`,
    `waiting on ${HEAD.slice(0, 7)}: 1 check pending`,
  ]);
  assert.equal(verdict(watched)[0],
    "UNKNOWN: cannot tell whether env.yml, nix.yml were skipped by filters or have not started");

  // With the pull_request run, GitHub has evaluated every pull_request workflow for this commit.
  const registered = watch([{ ...dispatched("success"), runs: [ciRun("pull_request")] }]);
  assert.equal(registered.code, 0);
  assert.deepEqual(registered.lines, [
    "READY",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} (head did not move during this watch)`,
    `checks on ${HEAD.slice(0, 7)}: 5 passed, 0 failed, 0 pending, 0 skipped`,
    "expected checks: all present (1 workflow that every push starts)",
    "reviewers:",
    `  ${DURABLE}: passed on ${HEAD.slice(0, 7)}`,
    `  Cursor automation: passed on ${HEAD.slice(0, 7)}`,
    "unresolved review threads: 0",
    "merge: MERGEABLE; GitHub merge state CLEAN; review decision none",
  ]);
});

// GitHub creates the check of a job that needs another job only when that job
// ends, and a run that needs approval or has an invalid file ends with no job.
test("a workflow run counts while its jobs do not exist", () => {
  const state = (run, jobs) => ({
    pullRequest: open(), workflows: PI_WORKFLOWS, runs: [run],
    checkRuns: [...reviewersPassed(), ...jobs.map((name) => check(name, "success", CI_SUITE))],
  });
  const between = watch([state(ciRun("pull_request", null), ["build-check"])]);
  assert.equal(between.code, 5);
  assert.equal(between.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(between.lines.includes("checks on abe04d4: 3 passed, 0 failed, 1 pending, 0 skipped"));
  assert.ok(between.lines.includes("  pending: workflow ci.yml"));

  const unapproved = watch([state(ciRun("pull_request", "action_required"), [])]);
  assert.equal(unapproved.code, 4);
  assert.equal(unapproved.lines[0], "BLOCKED: 1 check failed");
  assert.ok(unapproved.lines.includes(`  failed: workflow ci.yml (action_required) ${CI_RUN}`));
});

// 100 `gh pr checks --watch` jobs in 30 days ended on "no checks reported".
test("a commit without checks is waited on, then reported as unknown, never as ready", () => {
  const bare = { pullRequest: open() };
  const late = watch([bare, { ...bare, checkRuns: [check("build", "success")] }], { args: ["--interval", "0.05"], config: null });
  assert.equal(late.code, 0);
  assert.match(late.lines[0], /waiting on abe04d4: checks may not have registered yet$/);
  assert.equal(verdict(late)[0], "READY");
  assert.ok(late.lines.includes("expected checks: none known (no required status checks, no workflow that every push starts)"));

  const never = watch([bare], { args: ["--interval", "0.05"], config: null });
  assert.equal(never.code, 9);
  assert.equal(verdict(never)[0], "UNKNOWN: no checks on this commit, and nothing says whether any are expected");
});

// A private repository on 2026-11-10: 15 checks passed, but none of the nine
// required Depot CI checks had been reported 75 minutes after the push.
test("required status checks that were never reported keep the pull request from READY", () => {
  const rules = [
    { type: "pull_request", parameters: {} },
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "Depot CI / verify" }, { context: "Depot CI / checks" }] } },
  ];
  const state = {
    pullRequest: open({ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }), rules,
    checkRuns: [check("Review bot", "success")], statuses: [{ context: "app-verify", state: "success", target_url: "" }],
    comments: [{ user: { login: "greptile-apps[bot]" }, updated_at: "2026-11-10T16:30:56Z", body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})` }],
  };
  const missing = watch([state], { repo: "acme/app" });
  assert.equal(missing.code, 5);
  assert.equal(missing.lines[0],
    "BLOCKED: not ready; waiting for: 2 required checks not reported (Depot CI / verify, Depot CI / checks)");

  const reported = watch([{ ...state, checkRuns: [...state.checkRuns, check("Depot CI / verify", "success"), check("Depot CI / checks", "success")] }], { repo: "acme/app" });
  assert.equal(reported.code, 0);
  assert.deepEqual(reported.lines.slice(3), [
    "checks on abe04d4: 4 passed, 0 failed, 0 pending, 0 skipped",
    "expected checks: all present (2 required checks)",
    "reviewers:",
    "  Greptile: 5/5 on abe04d4",
    "  Review bot: passed on abe04d4",
    "unresolved review threads: 0",
    "merge: MERGEABLE; GitHub merge state BLOCKED; review decision REVIEW_REQUIRED (configuration allows a merge without approval)",
  ]);

  // Without that setting, the review that GitHub requires blocks.
  const comments = [{ ...state.comments[0], body: state.comments[0].body.replace("acme/app", "acme/other") }];
  const unapproved = watch([{ ...state, rules: [], comments }], { repo: "acme/other" });
  assert.equal(unapproved.code, 6);
  assert.equal(unapproved.lines[0], "BLOCKED: GitHub requires an approving review");
  assert.equal(unapproved.lines.at(-1), "merge: MERGEABLE; GitHub merge state BLOCKED; review decision REVIEW_REQUIRED");
});

test("an expected PR workflow becomes unknown at 300 seconds, but an unreported required check keeps waiting", () => {
  const missingWorkflow = {
    pullRequest: open(),
    workflows: { "ci.yml": "on: pull_request\njobs: {}" },
    checkRuns: [check("lint", "success")],
  };
  const args = ["--interval", "400", "--timeout", "1200"];
  const missing = watch([missingWorkflow], { config: null, args });
  assert.equal(missing.code, 9, missing.out);
  assert.match(verdict(missing)[0], /^UNKNOWN: no run of 1 workflow \(ci.yml\) after 300 s$/);
  assert.equal(missing.sleeps.length, 1);
  assert.ok(missing.sleeps[0] <= 300_000, JSON.stringify(missing.sleeps));

  const reviewerAndWorkflow = watch([missingWorkflow], {
    config: { "*": { reviewers: [{ name: "Review bot", check: "Review bot", timeoutSeconds: 450 }] } },
    args: ["--interval", "500"],
  });
  assert.equal(reviewerAndWorkflow.code, 9, reviewerAndWorkflow.out);
  assert.match(verdict(reviewerAndWorkflow)[0], /^UNKNOWN: no run of 1 workflow \(ci.yml\) after 450 s; Review bot: no review/);
  assert.equal(reviewerAndWorkflow.sleeps.length, 1);
  assert.ok(reviewerAndWorkflow.sleeps[0] <= 450_000, JSON.stringify(reviewerAndWorkflow.sleeps));

  const pending = watch([
    { ...missingWorkflow, checkRuns: [check("lint", null)] }, missingWorkflow,
  ], { config: null, args });
  assert.equal(pending.code, 9, pending.out);
  assert.match(verdict(pending)[0], /^UNKNOWN: no run of 1 workflow \(ci.yml\) after 400 s$/);
  assert.deepEqual(pending.sleeps, [400_000]);

  const required = {
    ...missingWorkflow,
    branch: { protection: { required_status_checks: { enforcement_level: "everyone", contexts: ["TARS review"] } } },
  };
  const waiting = watch([required], { config: null, args });
  assert.equal(waiting.code, 5, waiting.out);
  assert.equal(verdict(waiting)[0], "BLOCKED: timed out after 1200 s; waiting for: 1 required check not reported (TARS review)");
  const late = watch([required, required, {
    ...required, runs: [ciRun("pull_request")], checkRuns: [...required.checkRuns, check("TARS review", "success")],
  }], { config: null, args });
  assert.equal(late.code, 0, late.out);
  assert.deepEqual(late.sleeps, [400_000, 400_000]);
  const requiredOnly = watch([{ ...required, checkRuns: [check("TARS review", "success")] }],
    { config: null, args: ["--once", "--required-checks-only"] });
  assert.equal(requiredOnly.code, 0, requiredOnly.out);
});

test("watch-pr takes the repo timeout by default and lets --timeout override it, including zero", () => {
  const pending = { pullRequest: open(), checkRuns: [check("CI", null)] };
  const complete = { ...pending, checkRuns: [check("CI", "success")] };
  const config = { "*": { timeoutSeconds: 75 }, fitchmultz: { timeoutSeconds: 60 }, "fitchmultz/pi": { timeoutSeconds: 40 } };
  const scoped = watch([pending], { config, args: ["--interval", "60"] });
  assert.equal(scoped.code, 5, scoped.out);
  assert.match(verdict(scoped)[0], /timed out after 40 s/);
  const explicit = watch([pending], { config, args: ["--timeout", "20"] });
  assert.equal(explicit.code, 5, explicit.out);
  assert.match(verdict(explicit)[0], /timed out after 20 s/);
  const unlimited = watch([pending, complete], { config, args: ["--timeout", "0"] });
  assert.equal(unlimited.code, 0, unlimited.out);
  assert.deepEqual(unlimited.sleeps, [60_000]);
});

test("a private repo's rulesets upgrade notice does not hide classic required checks or other 403s", () => {
  const required = "classic CI";
  const state = {
    pullRequest: open(),
    checkRuns: [check("unrequired", "success")],
    branch: { protection: { required_status_checks: { enforcement_level: "everyone", contexts: [required] } } },
    fail: { endpoint: "/rules/branches/", status: 403, stderr: "gh: HTTP 403",
      body: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature." } },
  };
  const waiting = watch([state], { config: null });
  assert.equal(waiting.code, 5, waiting.out);
  assert.match(verdict(waiting)[0], /required check not reported \(classic CI\)/);
  const other403 = watch([{ ...state, fail: { ...state.fail, body: { message: "Resource not accessible" } } }], { config: null });
  assert.equal(other403.code, 7, other403.out);
  const classic403 = watch([{ ...state, fail: { ...state.fail, endpoint: "pi/branches/" } }], { config: null });
  assert.equal(classic403.code, 7, classic403.out);
});

test("the GitHub CLI comes from the owner's configuration, and WATCH_PR_GH overrides it", () => {
  const state = { pullRequest: open(), checkRuns: reviewersPassed() };
  assert.deepEqual(watch([state]).gh, ["gh-personal"]);
  assert.deepEqual(watch([state], { repo: "acme/app" }).gh, ["gh-work"]);
  assert.deepEqual(watch([state], { repo: "acme/app", env: { WATCH_PR_GH: "gh-other" } }).gh, ["gh-other"]);
  assert.deepEqual(watch([state], { config: null }).gh, ["gh"]);
  const reads = watch([state]).calls;
  assert.ok(reads.length > 0 && reads.every(({ argv }) => argv[0] === "api" && !argv.some((arg) => /^(-X|--method|--input)$/.test(arg))),
    "every GitHub call is a read");
});

test("a reviewer signs off only on the head commit", () => {
  const greptile = (score, sha) => ({
    user: { login: "greptile-apps[bot]" }, updated_at: "2026-11-10T16:30:56Z",
    body: `<h2>Confidence Score: ${score}</h2>\n<sub>Last reviewed commit: ["fix"](https://github.com/acme/app/commit/${sha})</sub>`,
  });
  const run = (state) => watch([{ pullRequest: open(), ...state }], { repo: "acme/app" });
  const bot = [check("Review bot", "success")];

  const stale = run({ checkRuns: bot, comments: [greptile("5/5", OLD)] });
  assert.equal(stale.code, 5);
  assert.equal(stale.lines[0], "BLOCKED: not ready; waiting for: Greptile: 5/5 on 11a9aa0, not on this commit");

  const low = run({ checkRuns: bot, comments: [greptile("3/5", HEAD)] });
  assert.equal(low.code, 8);
  assert.equal(low.lines[0], "BLOCKED: Greptile did not sign off: 3/5 on abe04d4 (needs 5/5)");

  const notStarted = run({ checkRuns: [check("build", "success")], comments: [greptile("5/5", HEAD)] });
  assert.equal(notStarted.code, 5);
  assert.equal(notStarted.lines[0], "BLOCKED: not ready; waiting for: Review bot: not started on abe04d4");

  // A rule that cannot be evaluated is not a sign-off.
  const noCommit = run({ checkRuns: bot, comments: [{ ...greptile("5/5", HEAD), body: "Confidence Score: 5/5" }] });
  assert.equal(noCommit.code, 9);
  assert.equal(noCommit.lines[0], "UNKNOWN: Greptile: 5/5, but its text does not name a commit");

  // The score can also be the body of a review, which GitHub ties to a commit.
  const review = run({ checkRuns: bot, reviews: [{ user: { login: "greptile-apps[bot]" }, submitted_at: "2026-11-10T16:30:56Z", commit_id: HEAD, body: "Confidence Score: 5/5" }] });
  assert.equal(review.code, 0);
  assert.ok(review.lines.includes("  Greptile: 5/5 on abe04d4"));

  const misspelled = watch([{ pullRequest: open() }], { config: { acme: { reviewer: [] } }, repo: "acme/app" });
  assert.equal(misspelled.code, 64);
  assert.match(misspelled.err, /"acme" has the unknown key "reviewer"/);
});

test("blockers keep the packaged watcher's exit codes", () => {
  const ok = reviewersPassed();
  const exit = (state) => {
    const result = watch([{ checkRuns: ok, ...state }]);
    return [result.code, result.lines[0]];
  };
  assert.deepEqual(exit({ pullRequest: open({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }) }),
    [2, "BLOCKED: merge conflicts with main"]);
  assert.deepEqual(exit({ pullRequest: open(), threads: [thread("a.ts", 3, "Fix this")] }),
    [3, "BLOCKED: 1 unresolved review thread"]);
  assert.deepEqual(exit({ pullRequest: open(), checkRuns: [...ok, check("build", "failure")] }), [4, "BLOCKED: 1 check failed"]);
  assert.deepEqual(exit({ pullRequest: open({ isDraft: true }) }), [6, "BLOCKED: pull request is a draft"]);
  assert.deepEqual(exit({ pullRequest: open({ reviewDecision: "CHANGES_REQUESTED" }) }), [6, "BLOCKED: a reviewer requested changes"]);
  assert.deepEqual(exit({ pullRequest: open({ state: "CLOSED" }) }), [6, "BLOCKED: pull request is closed without a merge"]);
  assert.deepEqual(exit({ pullRequest: open({ mergeStateStatus: "BEHIND" }) }), [6, "BLOCKED: head branch is behind main"]);
  assert.deepEqual(exit({ pullRequest: open({ mergeStateStatus: "BLOCKED" }) }),
    [9, "UNKNOWN: GitHub blocks the merge and the watcher found no cause"]);
  // A watch that is still waiting at its time limit ends and says what it waited for.
  const slow = watch([{ pullRequest: open(), checkRuns: [check(DURABLE, null), check(CURSOR, "success")] }],
    { args: ["--timeout", "0.3", "--interval", "0.05"] });
  assert.equal(slow.code, 5);
  assert.equal(verdict(slow)[0],
    `BLOCKED: timed out after 0.3 s; waiting for: 1 check pending; ${DURABLE}: running on abe04d4`);
  assert.deepEqual(watch([{ pullRequest: open({ state: "MERGED", mergedAt: "2026-11-10T17:16:21Z", mergeCommit: { oid: "96ab2f855" } }) }]).lines, [
    "MERGED",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} merged at 2026-11-10T17:16:21Z as 96ab2f8`,
  ]);

  // A failed read is retried five times; the packaged watcher has the same budget.
  const failed = watch([{ pullRequest: open() }], { args: ["--interval", "0.05"], fail: { stderr: "gh: HTTP 502: Bad Gateway" } });
  assert.equal(failed.code, 7);
  assert.equal(failed.calls.length, 5);
  assert.deepEqual(verdict(failed).slice(0, 2), [
    "BLOCKED: GitHub query failed 5 times in a row: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "pr: https://github.com/fitchmultz/pi/pull/418",
  ]);
  assert.match(verdict(failed)[2], /^github cli: gh-personal \(.*watch-pr\.json\)$/);

  // The wrong account cannot see the repository. Repeating that read cannot help.
  const stderr = "gh: Could not resolve to a Repository with the name 'fitchmultz/pi'.";
  const hidden = watch([{ pullRequest: open() }], { args: ["--interval", "0.05"], fail: {
    stderr, body: { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: stderr.slice(4) }] },
  } });
  assert.equal(hidden.code, 7);
  assert.equal(hidden.calls.length, 1);
  assert.equal(hidden.lines[0], `BLOCKED: GitHub query failed: gh-personal api graphql exited 1: ${stderr}`);
  assert.equal(watch([{ pullRequest: open() }], { args: ["--interval", "0"] }).code, 64);
});

function primaryLimitOnLaterPage(state, reset) {
  const message = "API rate limit exceeded for user ID 1234.";
  return {
    ...state,
    fail: {
      endpoint: "/check-runs?", firstPage: { check_runs: state.checkRuns },
      firstHeaders: { "X-Ratelimit-Remaining": "1" },
      status: 403, body: { message }, stderr: `gh: ${message} (HTTP 403)`,
      headers: { "X-Ratelimit-Resource": "core", "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": reset },
    },
  };
}

test("a reset inside the watch timeout resumes before the next ordinary poll", () => {
  const done = { pullRequest: open(), checkRuns: reviewersPassed() };
  const reset = Math.floor(Date.now() / 1000) + 2;
  const result = watch([primaryLimitOnLaterPage(done, reset), done], { args: ["--timeout", "4"], fastClock: false });
  assert.equal(result.code, 0, result.out);
  assert.match(verdict(result)[0], /^READY/);
  const reads = result.calls.filter(({ argv }) => argv[1].includes("/check-runs?"));
  assert.equal(reads.length, 2);
  assert.ok(reads[0].at < reset * 1000 && reads[1].at >= reset * 1000, "the retry waited for the reset");
});

test("a REST primary rate limit on a later page waits without spending query retries", () => {
  const done = { pullRequest: open(), checkRuns: reviewersPassed() };
  const limited = (reset) => primaryLimitOnLaterPage(done, reset);
  const reset = Math.floor(Date.now() / 1000) + 60;
  const timed = watch([limited(reset)], { args: ["--timeout", "0.6", "--interval", "0.05"] });
  assert.equal(timed.code, 5);
  assert.match(verdict(timed)[0], /^BLOCKED: timed out after 0.6 s; GitHub primary rate limit/);
  assert.ok(timed.out.includes(new Date(reset * 1000).toISOString()));
  assert.equal(timed.calls.filter(({ argv }) => argv[1].includes("/check-runs?")).length, 1);

  const once = watch([limited(reset)]);
  assert.equal(once.code, 7);
  assert.match(once.lines[0], /^BLOCKED: GitHub query failed: GitHub primary rate limit/);
  assert.equal(once.calls.filter(({ argv }) => argv[1].includes("/check-runs?")).length, 1);

  const expired = limited(Math.floor(Date.now() / 1000) - 1);
  const stale = watch([expired, done], { args: ["--timeout", "0.6"] });
  assert.equal(stale.code, 5);
  assert.equal(stale.calls.filter(({ argv }) => argv[1].includes("/check-runs?")).length, 1);

  const recovered = watch([...Array(5).fill(expired), done], { args: ["--timeout", "0", "--interval", "0.05"] });
  assert.equal(recovered.code, 0);
  assert.match(verdict(recovered)[0], /^READY/);
  assert.doesNotMatch(recovered.out, /retry \d\/5/);
  assert.equal(recovered.calls.filter(({ argv }) => argv[1].includes("/check-runs?")).length, 6);
});

test("GraphQL rate reports use their own reset or Retry-After, not a failed CI verdict", () => {
  const deadline = Math.floor(Date.now() / 1000) + 90;
  for (const [kind, message, headers] of [
    ["primary", "API rate limit exceeded", { "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": deadline }],
    ["secondary", "You have exceeded a secondary rate limit.", {
      "Retry-After": "30", "X-Ratelimit-Remaining": "43", "X-Ratelimit-Reset": deadline,
    }],
  ]) {
    const result = watch([], {
      args: ["--timeout", "0.3", "--interval", "0.05"],
      fail: { status: 200, headers, stderr: `gh: ${message}`, body: { errors: [{ type: "RATE_LIMITED", message }] } },
    });
    assert.equal(result.code, 5);
    assert.match(verdict(result)[0], new RegExp(`^BLOCKED: timed out after 0.3 s; GitHub ${kind} rate limit`));
    assert.equal(result.calls.length, 1);
    if (kind === "secondary") assert.ok(!result.out.includes(new Date(deadline * 1000).toISOString()));
  }

  const done = { pullRequest: open(), checkRuns: reviewersPassed() };
  const message = "You have exceeded a secondary rate limit.";
  const restricted = { fail: {
    endpoint: "graphql", status: 200, headers: { "Retry-After": "1" },
    stderr: `gh: ${message}`, body: { errors: [{ type: "RATE_LIMITED", message }] },
  } };
  const resumed = watch([restricted, done], { args: ["--timeout", "4"], fastClock: false });
  assert.equal(resumed.code, 0, resumed.out);
  const reads = resumed.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads")));
  assert.equal(reads.length, 2);
  assert.ok(reads[1].at - reads[0].at >= 1000, "the retry waited for Retry-After");

  const forbidden = watch([], { args: ["--interval", "0.05"], fail: {
    status: 403, headers: { "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": deadline },
    stderr: "gh: Resource not accessible by personal access token (HTTP 403)",
    body: { message: "Resource not accessible by personal access token" },
  } });
  assert.equal(forbidden.code, 7);
  assert.match(verdict(forbidden)[0], /Resource not accessible by personal access token/);
  assert.doesNotMatch(forbidden.out, /GitHub (primary|secondary) rate limit/);
});

// Seen on a real pull request: one cancelled and one successful run of verify.yml on the same commit.
test("a workflow that ran again on the commit counts once for each job name", () => {
  const runs = [
    { id: 42853700001, path: ".github/workflows/verify.yml", event: "pull_request", check_suite_id: 116058344570, status: "completed", conclusion: "cancelled" },
    { id: 42853900002, path: ".github/workflows/verify.yml", event: "pull_request", check_suite_id: 116058673261, status: "completed", conclusion: "success" },
  ];
  const result = watch([{
    pullRequest: open(), runs,
    checkRuns: [...reviewersPassed(), check("verify", "cancelled", 116058344570), check("verify", "success", 116058673261)],
  }]);
  assert.equal(result.code, 0);
  assert.ok(result.lines.includes("checks on abe04d4: 3 passed, 0 failed, 0 pending, 0 skipped"));

  // The cancelled run's check does not count as a failure while the new run has no job yet.
  const restarted = watch([{
    pullRequest: open(), runs: [runs[0], { ...runs[1], status: "queued", conclusion: null }],
    checkRuns: [...reviewersPassed(), check("verify", "cancelled", 116058344570)],
  }]);
  assert.equal(restarted.code, 5);
  assert.equal(restarted.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(restarted.lines.includes("  pending: workflow verify.yml"));

  // Seen on a real pull request: a later run of the same workflow and event held a different job. Both jobs count.
  const relabeled = watch([{
    pullRequest: open(), runs: [{ ...runs[0], conclusion: "failure" }, runs[1]],
    checkRuns: [...reviewersPassed(), check("Verification task", "failure", 116058344570), check("Verification unchanged", "success", 116058673261)],
  }]);
  assert.equal(relabeled.code, 4);
  assert.ok(relabeled.lines.includes("checks on abe04d4: 3 passed, 1 failed, 0 pending, 0 skipped"));
});

test("the verdict names the commit it is about when the head moves", () => {
  const before = { pullRequest: open({ headRefOid: OLD }), checkRuns: [check(DURABLE, null), check(CURSOR, "success")] };
  const after = { pullRequest: open(), checkRuns: reviewersPassed() };
  const moved = watch([before, after], { args: ["--interval", "0.05"] });
  assert.equal(moved.code, 0);
  assert.deepEqual(verdict(moved).slice(0, 3), [
    "READY",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} (head moved during this watch; it started on 11a9aa0)`,
  ]);

  // A push that lands while the watcher reads is found before READY is printed.
  const racing = watch([{ ...before, checkRuns: reviewersPassed(), confirmHead: HEAD }, after], { args: ["--interval", "0.05"] });
  assert.equal(racing.code, 0);
  assert.equal(verdict(racing)[2], `commit: ${HEAD} (head moved during this watch; it started on 11a9aa0)`);
});

// A failed job's completion notice carries the last 20 lines and 2048 bytes of its output.
test("the verdict block fits a background_command completion notice", () => {
  const long = "Résumé: this finding is long. ".repeat(40);
  const result = watch([{
    pullRequest: open(),
    threads: Array.from({ length: 30 }, (_, index) => thread(`packages/coding-agent/src/file-${index}.ts`, index + 1, `<b>P1</b> ${long}`)),
    checkRuns: [...reviewersPassed(), ...Array.from({ length: 40 }, (_, index) => check(`test (${index})`, "failure"))],
  }]);
  assert.equal(result.code, 3);
  assert.ok(result.lines.length <= 20, `${result.lines.length} lines`);
  assert.ok(Buffer.byteLength(result.out) <= 2048, `${Buffer.byteLength(result.out)} bytes`);
  assert.equal(result.lines[0], "BLOCKED: 30 unresolved review threads");
  assert.equal(result.lines.at(-1), "merge: MERGEABLE; GitHub merge state CLEAN; review decision none");
  assert.ok(result.lines.includes("checks on abe04d4: 2 passed, 40 failed, 0 pending, 0 skipped"));
  assert.ok(result.lines.includes("  failed: test (0) (failure) https://example.test/test%20(0)"));
  const firstThread = result.lines.find((line) => line.startsWith("  packages/coding-agent/src/file-0.ts:1 @cursor [p1]: "));
  assert.equal(firstThread.split("@cursor [p1]: ")[1], `P1 ${long}`.slice(0, 199) + "\u2026");
  const shown = (prefix) => result.lines.filter((line) => line.startsWith(prefix)).length;
  assert.ok(result.lines.includes(`  ... ${40 - shown("  failed: ")} more failed checks`));
  assert.ok(result.lines.includes(`  ... ${30 - shown("  packages/")} more threads`));
});

test("workflow triggers decide whether a push must start a run", () => {
  const kinds = (base) => Object.fromEntries(Object.entries(PI_WORKFLOWS).map(([name, text]) => [name, classifyWorkflow(text, base).kind]));
  assert.deepEqual(kinds("main"), { "ci.yml": "always", "nix.yml": "filtered", "env.yml": "filtered", "pr-gate.yml": "never", "npm-audit.yml": "never" });
  // A stacked pull request targets a feature branch, which `branches: [main]` excludes.
  assert.deepEqual(kinds("feature"), { "ci.yml": "never", "nix.yml": "never", "env.yml": "never", "pr-gate.yml": "never", "npm-audit.yml": "never" });
  for (const [text, kind] of [
    ["on: pull_request\n", "always"],
    ["'on': [push, pull_request_target] # every change\n", "always"],
    ["on:\n- push\n- pull_request\njobs: {}\n", "always"],
    ["on:\n  pull_request:\n    types: [opened, reopened, synchronize, edited]\n", "always"],
    ["on:\n  pull_request:\n    branches:\n    - main\n    paths-ignore:\n    - 'docs/**'\n", "filtered"],
    ["on:\n  pull_request:\n    branches: ['release/**']\n", "filtered"],
    ["on: {pull_request: {types: [labeled]}, push: {branches: [main]}}\n", "never"],
    ["on:\n  workflow_dispatch:\n    inputs:\n      pr:\n        description: |\n          Number: of the pull_request\n", "never"],
    ["on:\n  pull_request: &filters\n    branches: [main]\n", "unreadable"],
    ["name: no triggers\njobs: {}\n", "unreadable"],
    // A tab counts only inside the `on:` section, not in a job's script.
    ["on:\n\tpull_request:\n", "unreadable"],
    ["on:\n  schedule:\n  - cron: '0 3 * * *'\njobs:\n  build:\n    steps:\n    - run: |\n        cat > Makefile <<'EOF'\n        all:\n        \tmake it\n        EOF\n", "never"],
    ["on: pull_request\njobs:\n  build:\n    steps:\n    - run: |\n        \techo tab\n", "always"],
  ]) assert.equal(classifyWorkflow(text, "main").kind, kind, text);

  const unreadable = watch([{ pullRequest: open(), checkRuns: reviewersPassed(), workflows: { "ci.yml": "on:\n  pull_request: &filters\n    branches: [main]\n" } }]);
  assert.equal(unreadable.code, 9);
  assert.equal(unreadable.lines[0], "UNKNOWN: cannot read the triggers of ci.yml");
});

// A watcher started right after a push can read GitHub before the pull request
// reports the new head, and would judge the previous commit's checks.
test("--sha waits for the pushed commit before evaluating anything", () => {
  const stale = {
    pullRequest: open({ headRefOid: OLD }),
    checkRuns: [check(DURABLE, "failure"), check(CURSOR, "success")],
  };
  const landed = { pullRequest: open(), checkRuns: reviewersPassed() };

  // The previous head's failed check is never judged; the verdict is about the requested commit.
  const waited = watch([stale, landed], { args: ["--sha", HEAD.slice(0, 7), "--interval", "0.05"] });
  assert.equal(waited.code, 0);
  assert.deepEqual(waited.lines.slice(0, 1).map((line) => line.replace(/^\S+ /, "")), [
    `waiting for the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
  ]);
  assert.deepEqual(verdict(waited).slice(0, 3), [
    "READY",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} (head did not move during this watch)`,
  ]);

  // A head that does not reach the commit is waited for under the watch's own timeout.
  const stuck = watch([stale], { args: ["--sha", HEAD, "--interval", "0.05", "--timeout", "0.3"] });
  assert.equal(stuck.code, 5);
  assert.equal(verdict(stuck)[0], `BLOCKED: timed out after 0.3 s; waiting for: the head to reach ${HEAD.slice(0, 7)}`);

  // --once takes one look: the head simply has not reached the commit yet.
  const glance = watch([stale], { args: ["--sha", HEAD, "--once"] });
  assert.equal(glance.code, 5);
  assert.equal(glance.lines[0], `BLOCKED: not ready; waiting for: the head to reach ${HEAD.slice(0, 7)}`);

  // A successful wait between failed reads resets the retry budget, so the failures are not "in a row".
  const fail502 = { fail: { stderr: "gh: HTTP 502: Bad Gateway" } };
  const recovered = watch([fail502, fail502, fail502, fail502, stale, fail502, landed], {
    args: ["--sha", HEAD.slice(0, 7), "--interval", "0.05"],
  });
  assert.equal(recovered.code, 0);
  assert.deepEqual(recovered.lines.map((line) => line.replace(/^\S+ /, "")).slice(0, 6), [
    "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "retry 2/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "retry 3/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "retry 4/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    `waiting for the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
    "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
  ]);

  assert.equal(watch([{ pullRequest: open() }], { args: ["--sha", "zzzzzzz"] }).code, 64);
});

test("GH_TOKEN and GITHUB_TOKEN are stripped before invoking the configured GitHub CLI", () => {
  const state = { pullRequest: open(), checkRuns: reviewersPassed() };
  const result = watch([state], {
    repo: "acme/app",
    config: { "*": { gh: "gh-personal" }, acme: { gh: "gh-work" } },
    env: { GH_TOKEN: "ghp_should_be_stripped", GITHUB_TOKEN: "ghp_also_stripped" },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.gh, ["gh-work"]);
  assert.ok(result.calls.length > 0);
  assert.ok(result.calls.every((call) => call.env.hasGhToken === false && call.env.hasGithubToken === false));
});

test("--required-checks-only settles non-required pending/cancelled checks and fails closed without required checks", () => {
  const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Depot CI / verify" }] } }];
  const greptilePass = {
    user: { login: "greptile-apps[bot]" }, updated_at: "2026-11-10T16:30:56Z",
    body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
  };
  const state = {
    pullRequest: open({ mergeStateStatus: "CLEAN" }),
    rules,
    workflows: PI_WORKFLOWS,
    checkRuns: [
      check("Review bot", "success"),
      check("Depot CI / verify", "success"),
      check("Optional Deploy", null, 9100, "waiting"),
      check("Cancelled Bench", "cancelled", 9101),
    ],
    comments: [greptilePass],
  };
  const ready = watch([state], { repo: "acme/app", args: ["--once", "--required-checks-only"] });
  assert.equal(ready.code, 0, ready.out);
  assert.equal(ready.lines[0], "READY");
  assert.ok(ready.lines.includes(`checks on ${HEAD.slice(0, 7)}: 2 passed, 0 failed, 0 pending, 0 skipped, 2 optional`));
  assert.ok(ready.lines.includes("  optional (ignored): Optional Deploy (waiting), Cancelled Bench (cancelled)"));
  assert.ok(ready.lines.includes("expected checks: all required present (1 required check; --required-checks-only)"));

  // Settles on poll transition as soon as the required check passes, while a manual-approval deploy job stays waiting.
  const poll1 = {
    ...state,
    checkRuns: [
      check("Review bot", "success"),
      check("Depot CI / verify", null, 9105, "in_progress"),
      check("Optional Deploy", null, 9100, "waiting"),
    ],
  };
  const settled = watch([poll1, state], {
    repo: "acme/app",
    args: ["--required-checks-only", "--interval", "0.05"],
  });
  assert.equal(settled.code, 0, settled.out);
  assert.match(settled.lines[0], /waiting on abe04d4: 1 check pending$/);
  assert.equal(verdict(settled)[0], "READY");

  // Non-required explicit failure or timed_out STILL blocks even with --required-checks-only.
  for (const conclusion of ["failure", "timed_out"]) {
    const failedOptional = watch([{
      ...state,
      checkRuns: [...state.checkRuns, check("Optional Lint", conclusion, 9102)],
    }], { repo: "acme/app", args: ["--once", "--required-checks-only"] });
    assert.equal(failedOptional.code, 4, `expected exit 4 for ${conclusion}: ${failedOptional.out}`);
    assert.equal(failedOptional.lines[0], "BLOCKED: 1 check failed");
  }

  // Fail-closed: required checks declared by branch protection/rulesets are NEVER ignored.
  const reqPending = watch([{
    ...state,
    checkRuns: [check("Review bot", "success"), check("Depot CI / verify", null, 9103, "in_progress")],
  }], { repo: "acme/app", args: ["--once", "--required-checks-only"] });
  assert.equal(reqPending.code, 5, reqPending.out);
  assert.equal(reqPending.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");

  const reqCancelled = watch([{
    ...state,
    checkRuns: [check("Review bot", "success"), check("Depot CI / verify", "cancelled", 9104)],
  }], { repo: "acme/app", args: ["--once", "--required-checks-only"] });
  assert.equal(reqCancelled.code, 4, reqCancelled.out);
  assert.equal(reqCancelled.lines[0], "BLOCKED: 1 check failed");

  // Fail-closed: configured reviewer checks are NEVER ignored even if not listed in GitHub rules.
  const revPending = watch([{
    ...state,
    checkRuns: [check("Review bot", null, 9106, "in_progress"), check("Depot CI / verify", "success")],
  }], { repo: "acme/app", args: ["--once", "--required-checks-only"] });
  assert.equal(revPending.code, 5, revPending.out);
  assert.match(revPending.lines[0], /Review bot: running/);

  const revCancelled = watch([{
    ...state,
    checkRuns: [check("Review bot", "cancelled", 9107), check("Depot CI / verify", "success")],
  }], { repo: "acme/app", args: ["--once", "--required-checks-only"] });
  assert.equal(revCancelled.code, 4, revCancelled.out);
  assert.equal(revCancelled.lines[0], "BLOCKED: 1 check failed");

  // Missing required check STILL waits under --required-checks-only.
  const missingReq = watch([{
    ...state,
    checkRuns: [check("Review bot", "success"), check("Optional Deploy", null, 9100, "waiting")],
  }], { repo: "acme/app", args: ["--once", "--required-checks-only"] });
  assert.equal(missingReq.code, 5, missingReq.out);
  assert.equal(missingReq.lines[0], "BLOCKED: not ready; waiting for: 1 required check not reported (Depot CI / verify)");

  // Fail-closed: if GitHub declares no required status checks, --required-checks-only returns UNKNOWN (exit 9).
  const noRules = watch([{
    pullRequest: open(),
    checkRuns: [...reviewersPassed(), check("build", "success")],
  }], { args: ["--once", "--required-checks-only"] });
  assert.equal(noRules.code, 9, noRules.out);
  assert.equal(noRules.lines[0], "UNKNOWN: --required-checks-only requested, but GitHub declares no required status checks for main");

  // Must fail closed immediately even when pending checks or an always-on workflow are still waiting.
  const noRulesPending = watch([{
    pullRequest: open(),
    workflows: PI_WORKFLOWS,
    checkRuns: [...reviewersPassed(), check("build", null)],
  }], { args: ["--once", "--required-checks-only"] });
  assert.equal(noRulesPending.code, 9, noRulesPending.out);
  assert.equal(noRulesPending.lines[0], "UNKNOWN: --required-checks-only requested, but GitHub declares no required status checks for main");
  assert.ok(noRulesPending.lines.includes("expected checks: none declared (required by --required-checks-only)"));
});

test("unresolved review threads show commit SHA (head vs older) and parsed severity in watch-pr without extra API calls", () => {
  const headThread = richThread({
    id: "PRRT_head",
    path: "app/auth.ts",
    line: 88,
    comments: [{
      id: "PRRC_1",
      fullDatabaseId: "1001",
      commit: { oid: HEAD },
      originalCommit: { oid: HEAD },
      author: { login: "tars-reviewer" },
      body: "[blocks] Missing tenant check before lookup",
      url: "https://github.com/fitchmultz/pi/pull/418#discussion_r1001",
      createdAt: "2026-11-20T01:00:00Z",
      outdated: false,
    }],
  });
  const olderThread = richThread({
    id: "PRRT_older",
    isOutdated: true,
    path: "app/rate.ts",
    line: null,
    originalLine: 210,
    comments: [{
      id: "PRRC_2",
      fullDatabaseId: "1002",
      // Even if GitHub slid commit.oid to HEAD, originalCommit reflects where it was authored.
      commit: { oid: HEAD },
      originalCommit: { oid: OLD },
      author: { login: "cursor" },
      body: "<!-- CURSOR_AUTOMATION_ID: abc -->\n**Medium: Rate-limit wait floors on interval**",
      url: "https://github.com/fitchmultz/pi/pull/418#discussion_r1002",
      createdAt: "2026-11-19T23:00:00Z",
      outdated: true,
    }],
  });
  const result = watch([{
    pullRequest: open(),
    checkRuns: reviewersPassed(),
    threads: [headThread, olderThread],
  }]);
  assert.equal(result.code, 3, result.out);
  assert.ok(result.lines.length <= 20);
  assert.ok(Buffer.byteLength(result.out) <= 2048);
  assert.ok(result.lines.includes(
    `  app/auth.ts:88 @tars-reviewer [${HEAD.slice(0, 7)} head, blocks]: [blocks] Missing tenant check before lookup`,
  ), result.out);
  assert.ok(result.lines.includes(
    `  app/rate.ts:210 @cursor [${OLD.slice(0, 7)} older, medium]: **Medium: Rate-limit wait floors on interval**`,
  ), result.out);
  // Verify only ONE reviewThreads GraphQL query was made (no extra API call).
  const threadQueries = result.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads")));
  assert.equal(threadQueries.length, 1);
  const queryArg = threadQueries[0].argv.find((arg) => arg.startsWith("query="));
  assert.match(queryArg, /rootComment:comments\(first:1\)/);
  assert.match(queryArg, /comments\(last:20\)/);
  assert.match(queryArg, /totalCount/);
  assert.match(queryArg, /originalCommit\{oid\}/);
  assert.match(queryArg, /isOutdated/);
});

test("pr-threads.mjs lists, replies to, and resolves threads using shared repo routing and env sanitization", () => {
  const threads = [
    richThread({
      id: "PRRT_open_1",
      path: "src/server.ts",
      line: 54,
      comments: [
        {
          id: "PRRC_10",
          fullDatabaseId: "2010",
          commit: { oid: HEAD },
          originalCommit: { oid: HEAD },
          author: { login: "tars-reviewer" },
          body: "`fix-if-cheap`: extract repeated header parser",
          url: "https://github.com/acme/app/pull/418#discussion_r2010",
          createdAt: "2026-11-20T02:00:00Z",
          outdated: false,
        },
        {
          id: "PRRC_11",
          fullDatabaseId: "2011",
          commit: { oid: HEAD },
          originalCommit: { oid: HEAD },
          author: { login: "dev" },
          body: "Will clean up in next push.",
          url: "https://github.com/acme/app/pull/418#discussion_r2011",
          createdAt: "2026-11-20T02:05:00Z",
          outdated: false,
        },
      ],
    }),
    richThread({
      id: "PRRT_resolved_1",
      isResolved: true,
      isOutdated: true,
      path: "src/old.ts",
      line: 12,
      comments: [{
        id: "PRRC_12",
        fullDatabaseId: "2012",
        commit: { oid: OLD },
        originalCommit: { oid: OLD },
        author: { login: "cursor" },
        body: "Nit: typo in log message",
        url: "https://github.com/acme/app/pull/418#discussion_r2012",
        createdAt: "2026-11-19T22:00:00Z",
        outdated: true,
      }],
    }),
  ];
  const pollState = {
    pullRequest: open({ url: "https://github.com/acme/app/pull/418" }),
    threads,
  };

  // --list routes acme/app through gh-work, strips GH_TOKEN/GITHUB_TOKEN, and omits resolved threads.
  const listed = runThreads([pollState], {
    args: ["https://github.com/acme/app/pull/418", "--list"],
    env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked2" },
  });
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(listed.gh, ["gh-work"]);
  assert.ok(listed.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
  assert.match(listed.out, /^pr: https:\/\/github\.com\/acme\/app\/pull\/418$/m);
  assert.match(listed.out, /^unresolved threads: 1$/m);
  assert.match(listed.out, /PRRT_open_1\s+src\/server\.ts:54\s+@tars-reviewer\s+abe04d4 \(head\)\s+\[fix-if-cheap\]\s+\(2 comments\)/);
  assert.match(listed.out, /url: https:\/\/github\.com\/acme\/app\/pull\/418#discussion_r2010/);
  assert.doesNotMatch(listed.out, /PRRT_resolved_1/);

  // --list --all --json includes resolved threads and structured metadata.
  const listedJson = runThreads([pollState], {
    args: ["418", "--repo", "acme/app", "--list", "--all", "--json"],
  });
  assert.equal(listedJson.code, 0, listedJson.err);
  const payload = JSON.parse(listedJson.out);
  assert.equal(payload.unresolvedCount, 1);
  assert.equal(payload.threads.length, 2);
  assert.equal(payload.threads[0].id, "PRRT_open_1");
  assert.equal(payload.threads[0].severity, "fix-if-cheap");
  assert.equal(payload.threads[0].databaseId, "2010");
  assert.equal(payload.threads[1].isResolved, true);
  assert.equal(payload.threads[1].severity, "nit");

  // --reply + --resolve works without a PR number, preserves special shell characters in body-file,
  // and routes through gh-work.
  const replyText = "Fixed in `abc1234` — safe against $(whoami) and \"$HOME\".\n\nSecond line.";
  const replied = runThreads([pollState], {
    args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE", "--resolve", "PRRT_open_1"],
    bodyFileContent: replyText,
    env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked2" },
  });
  assert.equal(replied.code, 0, replied.err);
  assert.deepEqual(replied.gh, ["gh-work"]);
  assert.ok(replied.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
  assert.equal(replied.calls.length, 2);
  assert.ok(replied.calls[0].argv.includes("threadId=PRRT_open_1"));
  assert.ok(replied.calls[0].argv.includes(`body=${replyText}`));
  assert.ok(replied.calls[1].argv.some((arg) => arg.includes("resolveReviewThread")));
  assert.match(replied.out, /^replied: PRRT_open_1 -> https:\/\/github\.com\/example\/repo\/pull\/418#discussion_r999001$/m);
  assert.match(replied.out, /^resolved: PRRT_open_1$/m);

  // If --resolve returns isResolved: false, exit 7.
  const unconfirmed = runThreads([{ ...pollState, resolveConfirmed: false }], {
    args: ["--repo", "acme/app", "--resolve", "PRRT_open_1"],
  });
  assert.equal(unconfirmed.code, 7);
  assert.match(unconfirmed.err, /did not confirm resolution/);

  // Usage validation exits 64 without calling GitHub.
  assert.equal(runThreads([], { args: ["--repo", "acme/app", "--reply", "PRRT_open_1"] }).code, 64);
  assert.equal(runThreads([], { args: ["--repo", "acme/app", "--body-file", "$BODY_FILE"], bodyFileContent: "hi" }).code, 64);
  assert.equal(runThreads([], { args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE"], bodyFileContent: "   \n" }).code, 64);
  assert.equal(runThreads([], { args: ["--repo", "acme/app", "--list"] }).code, 64);
});

test("unaddressed PR conversation comments (Grok Bot flags and human reviewers) block watch-pr until replied to", () => {
  const baseState = {
    pullRequest: open({ author: { login: "fitchmultz" } }),
    checkRuns: [...ciJobs("success"), ...reviewersPassed()],
    runs: [ciRun("pull_request")],
    workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
  };

  // 1. Grok Bot review flag posted under the PR author's own login blocks READY with exit 3.
  const grokComment = {
    id: "IC_grok_1",
    fullDatabaseId: "7055945936",
    author: { login: "fitchmultz" },
    body: `Review flag on head ${HEAD.slice(0, 8)} (branch feat/agy): use mise instead.\n\n— Attributed to Grok Bot (PR Review)\n`,
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055945936",
    createdAt: "2026-11-21T02:29:47Z",
    updatedAt: "2026-11-21T02:29:47Z",
    isMinimized: false,
  };
  const blockedGrok = watch([{ ...baseState, issueComments: [grokComment] }]);
  assert.equal(blockedGrok.code, 3, blockedGrok.out);
  assert.equal(blockedGrok.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(blockedGrok.out, /unaddressed PR comments: 1/);
  assert.match(blockedGrok.out, new RegExp(`PR comment @fitchmultz \\(Grok Bot \\(PR Review\\)\\) \\[${HEAD.slice(0, 7)} head\\]: Review flag on head`));

  // pr-threads.mjs --list surfaces the unaddressed PR comment in text and JSON.
  const listed = runThreads([{ ...baseState, issueComments: [grokComment] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list"],
  });
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, /unaddressed PR comments: 1/);
  assert.match(listed.out, /IC_grok_1\s+PR comment\s+@fitchmultz \(Grok Bot \(PR Review\)\)/);
  assert.match(listed.out, /url: https:\/\/github\.com\/fitchmultz\/pi\/pull\/418#issuecomment-7055945936/);

  const listedJson = runThreads([{ ...baseState, issueComments: [grokComment] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list", "--json"],
  });
  assert.equal(listedJson.code, 0, listedJson.err);
  const jsonPayload = JSON.parse(listedJson.out);
  assert.equal(jsonPayload.unaddressedCommentCount, 1);
  assert.equal(jsonPayload.comments[0].attribution, "Grok Bot (PR Review)");

  // 2. An unrelated author reply (even quoting the flag) does NOT clear an attributed review flag
  //    or become a second flag itself; minimizing the flag (`pr-threads.mjs --resolve IC_...`) clears it.
  const quotedReply = {
    id: "IC_reply_1",
    fullDatabaseId: "7055946000",
    author: { __typename: "User", login: "fitchmultz" },
    body: `> Review flag on head ${HEAD.slice(0, 8)} (branch feat/agy): use mise instead.\n> — Attributed to Grok Bot (PR Review)\n\nAddressed the Grok Bot review flag: switched to mise \`antigravity-cli = "latest"\`.`,
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946000",
    createdAt: "2026-11-21T02:32:00Z",
    updatedAt: "2026-11-21T02:32:00Z",
    isMinimized: false,
  };
  const stillBlockedByFlag = watch([{ ...baseState, issueComments: [grokComment, quotedReply] }]);
  assert.equal(stillBlockedByFlag.code, 3, stillBlockedByFlag.out);
  assert.equal(stillBlockedByFlag.lines[0], "BLOCKED: 1 unaddressed PR comment");

  const resolvedFlag = runThreads([baseState], {
    args: ["--repo", "fitchmultz/pi", "--resolve", "IC_grok_1"],
  });
  assert.equal(resolvedFlag.code, 0, resolvedFlag.err);
  assert.match(resolvedFlag.out, /^resolved: IC_grok_1$/m);
  assert.ok(resolvedFlag.calls[0].argv.some((arg) => arg.includes("minimizeComment")));

  const cleared = watch([{ ...baseState, issueComments: [{ ...grokComment, isMinimized: true }, quotedReply] }]);
  assert.equal(cleared.code, 0, cleared.out);
  assert.equal(cleared.lines[0], "READY");

  // 3. Human reviewer comments and severity-tagged bot comments are NOT cleared by a generic
  //    author comment (like "thanks, looking") or a reply referencing a different comment;
  //    they clear only when minimized or explicitly linked/quoted by a later PR-author reply.
  const humanComment = {
    id: "IC_human_1",
    fullDatabaseId: "7055946100",
    author: { __typename: "User", login: "teammate" },
    body: "Please also update the README before merging.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946100",
    createdAt: "2026-11-21T02:33:00Z",
    updatedAt: "2026-11-21T02:33:00Z",
    isMinimized: false,
  };
  const taggedBotFinding = {
    id: "IC_bot_sev_1",
    fullDatabaseId: "7055946150",
    author: { __typename: "Bot", login: "security-scanner" },
    body: "[high] Avoid shell interpolation in build script.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946150",
    createdAt: "2026-11-21T02:33:30Z",
    updatedAt: "2026-11-21T02:33:30Z",
    isMinimized: false,
  };
  const genericAuthorReply = {
    id: "IC_generic_1",
    fullDatabaseId: "7055946160",
    author: { __typename: "User", login: "fitchmultz" },
    body: "Thanks, looking into these now.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946160",
    createdAt: "2026-11-21T02:34:00Z",
    updatedAt: "2026-11-21T02:34:00Z",
    isMinimized: false,
  };
  const stillBlockedAfterGeneric = watch([{
    ...baseState,
    issueComments: [{ ...grokComment, isMinimized: true }, humanComment, taggedBotFinding, genericAuthorReply],
  }]);
  assert.equal(stillBlockedAfterGeneric.code, 3, stillBlockedAfterGeneric.out);
  assert.equal(stillBlockedAfterGeneric.lines[0], "BLOCKED: 2 unaddressed PR comments");

  // Quoting only the human comment clears it while leaving the tagged bot finding blocking.
  const quoteHumanReply = {
    id: "IC_quote_human_1",
    fullDatabaseId: "7055946170",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> Please also update the README before merging.\nUpdated README in the latest push.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946170",
    createdAt: "2026-11-21T02:35:00Z",
    updatedAt: "2026-11-21T02:35:00Z",
    isMinimized: false,
  };
  const botStillBlocked = watch([{
    ...baseState,
    issueComments: [humanComment, taggedBotFinding, quoteHumanReply],
  }]);
  assert.equal(botStillBlocked.code, 3, botStillBlocked.out);
  assert.equal(botStillBlocked.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(botStillBlocked.out, /PR comment @security-scanner \[high\]:/);

  // Linking the bot finding by #issuecomment-<id> clears it too.
  const linkBotReply = {
    id: "IC_link_bot_1",
    fullDatabaseId: "7055946180",
    author: { __typename: "User", login: "fitchmultz" },
    body: "Fixed #issuecomment-7055946150 by passing arguments as an array.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946180",
    createdAt: "2026-11-21T02:36:00Z",
    updatedAt: "2026-11-21T02:36:00Z",
    isMinimized: false,
  };
  const clearedHumanAndBot = watch([{
    ...baseState,
    issueComments: [humanComment, taggedBotFinding, quoteHumanReply, linkBotReply],
  }]);
  assert.equal(clearedHumanAndBot.code, 0, clearedHumanAndBot.out);
  assert.equal(clearedHumanAndBot.lines[0], "READY");

  // An ambiguous quote matching a shared substring of two earlier comments clears neither.
  const sharedA = {
    id: "IC_shared_a",
    fullDatabaseId: "7055946191",
    author: { __typename: "User", login: "bob" },
    body: "Please fix the race in the watcher sleep path before merging.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946191",
    createdAt: "2026-11-21T02:37:00Z",
    updatedAt: "2026-11-21T02:37:00Z",
    isMinimized: false,
  };
  const sharedB = {
    id: "IC_shared_b",
    fullDatabaseId: "7055946192",
    author: { __typename: "User", login: "carol" },
    body: "Please fix the flaky exact-hosts job; it timed out twice.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946192",
    createdAt: "2026-11-21T02:37:10Z",
    updatedAt: "2026-11-21T02:37:10Z",
    isMinimized: false,
  };
  const ambiguousQuoteReply = {
    id: "IC_ambiguous_reply",
    fullDatabaseId: "7055946193",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> Please fix the\nPatched the watcher sleep path.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946193",
    createdAt: "2026-11-21T02:37:20Z",
    updatedAt: "2026-11-21T02:37:20Z",
    isMinimized: false,
  };
  const ambiguousStillBlocked = watch([{
    ...baseState,
    issueComments: [sharedA, sharedB, ambiguousQuoteReply],
  }]);
  assert.equal(ambiguousStillBlocked.code, 3, ambiguousStillBlocked.out);
  assert.equal(ambiguousStillBlocked.lines[0], "BLOCKED: 2 unaddressed PR comments");

  // One reply quoting two distinct findings in separate blocks clears both.
  const multiFindingReply = {
    id: "IC_multi_reply",
    fullDatabaseId: "7055946194",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> Please fix the race in the watcher sleep path before merging.\nFixed sleep race.\n\n> Please fix the flaky exact-hosts job; it timed out twice.\nStabilized exact-hosts.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946194",
    createdAt: "2026-11-21T02:37:30Z",
    updatedAt: "2026-11-21T02:37:30Z",
    isMinimized: false,
  };
  const multiCleared = watch([{
    ...baseState,
    issueComments: [sharedA, sharedB, multiFindingReply],
  }]);
  assert.equal(multiCleared.code, 0, multiCleared.out);
  assert.equal(multiCleared.lines[0], "READY");

  // A full-comment quote containing a shared boilerplate header line still uniquely clears its target.
  const boilerBot1 = {
    id: "IC_boiler_1",
    fullDatabaseId: "7055946195",
    author: { __typename: "Bot", login: "scanner" },
    body: "**Severity:** high\nFix path traversal in upload handler.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946195",
    createdAt: "2026-11-21T02:38:00Z",
    updatedAt: "2026-11-21T02:38:00Z",
    isMinimized: false,
  };
  const boilerBot2 = {
    id: "IC_boiler_2",
    fullDatabaseId: "7055946196",
    author: { __typename: "Bot", login: "scanner" },
    body: "**Severity:** high\nValidate redirect host before following.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946196",
    createdAt: "2026-11-21T02:38:10Z",
    updatedAt: "2026-11-21T02:38:10Z",
    isMinimized: false,
  };
  const fullQuoteBoiler1 = {
    id: "IC_boiler_reply_1",
    fullDatabaseId: "7055946197",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> **Severity:** high\n> Fix path traversal in upload handler.\nFixed upload path normalization.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946197",
    createdAt: "2026-11-21T02:38:20Z",
    updatedAt: "2026-11-21T02:38:20Z",
    isMinimized: false,
  };
  const onlySecondRemains = watch([{
    ...baseState,
    issueComments: [boilerBot1, boilerBot2, fullQuoteBoiler1],
  }]);
  assert.equal(onlySecondRemains.code, 3, onlySecondRemains.out);
  assert.equal(onlySecondRemains.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(onlySecondRemains.out, /Validate redirect host/);

  const deployBot = {
    id: "IC_deploy_1",
    fullDatabaseId: "7055946200",
    author: { __typename: "Bot", login: "cloudflare-workers-and-pages" },
    body: "Preview deployed to https://preview.example.com",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946200",
    createdAt: "2026-11-21T02:34:00Z",
    updatedAt: "2026-11-21T02:34:00Z",
    isMinimized: false,
  };
  const linearLinkbackBot = {
    id: "IC_linear_linkback_1",
    fullDatabaseId: "7055946201",
    author: { __typename: "Bot", login: "linear-code" },
    body: "<!-- linear-linkback -->\nIssue description mentioning `fix-if-cheap` cleanup.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946201",
    createdAt: "2026-11-21T02:34:10Z",
    updatedAt: "2026-11-21T02:34:10Z",
    isMinimized: false,
  };
  const tarsSummaryBot = {
    id: "IC_tars_summary_1",
    fullDatabaseId: "7055946202",
    author: { __typename: "Bot", login: "workos-tars" },
    body: "<!-- tars-review -->\n**blocks · medium**\nSee inline threads for details.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946202",
    createdAt: "2026-11-21T02:34:20Z",
    updatedAt: "2026-11-21T02:34:20Z",
    isMinimized: false,
  };
  const piTarsSummaryBot = {
    id: "IC_pi_tars_summary_1",
    fullDatabaseId: "7055946203",
    author: { __typename: "Bot", login: "workos-tars" },
    body: "<!-- pi-tars -->\n**blocks · medium**\nSummary updated.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946203",
    createdAt: "2026-11-21T02:34:30Z",
    updatedAt: "2026-11-21T02:34:30Z",
    isMinimized: false,
  };
  const ignored = watch([{
    ...baseState,
    issueComments: [{ ...grokComment, isMinimized: true }, deployBot, linearLinkbackBot, tarsSummaryBot, piTarsSummaryBot],
  }]);
  assert.equal(ignored.code, 0, ignored.out);
  assert.equal(ignored.lines[0], "READY");

  // 4. Configured text reviewer verdicts in GraphQL (no `[bot]` suffix) are handled by reviewerStates,
  //    not flagged as unaddressed comments.
  const greptileState = {
    pullRequest: open({ author: { __typename: "User", login: "fitchmultz" }, reviewDecision: "REVIEW_REQUIRED" }),
    checkRuns: [check("Review bot", "success")],
    comments: [{
      user: { login: "greptile-apps[bot]" },
      updated_at: "2026-11-10T16:30:56Z",
      body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
    }],
    issueComments: [{
      id: "IC_greptile_1",
      fullDatabaseId: "7055946300",
      author: { __typename: "Bot", login: "greptile-apps" },
      body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
      url: "https://github.com/acme/app/pull/418#issuecomment-7055946300",
      createdAt: "2026-11-10T16:30:56Z",
      updatedAt: "2026-11-10T16:30:56Z",
      isMinimized: false,
    }],
    rules: [],
  };
  const greptileReady = watch([greptileState], { repo: "acme/app" });
  assert.equal(greptileReady.code, 0, greptileReady.out);
  assert.equal(greptileReady.lines[0], "READY");

  // 5. When a PR has >100 conversation comments (`hasPreviousPage: true`), watch-pr paginates all comments
  //    so an older unaddressed comment is still caught.
  const paginated = watch([{
    ...baseState,
    issueCommentsHasPreviousPage: true,
    issueComments: [deployBot],
    allIssueComments: [grokComment, deployBot],
  }]);
  assert.equal(paginated.code, 3, paginated.out);
  assert.equal(paginated.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(paginated.out, /Grok Bot \(PR Review\)/);
});

test("watch-pr defaults --interval to 60s and clamps positive intervals below 30s to 30s without error", () => {
  const pending = { pullRequest: open(), checkRuns: [check(DURABLE, null), check(CURSOR, "success")] };
  const ready = { pullRequest: open(), checkRuns: reviewersPassed() };

  const clamped = watch([pending, ready], { args: ["--interval", "5"] });
  assert.equal(clamped.code, 0, clamped.out + clamped.err);
  assert.equal(clamped.err, "");
  assert.equal(clamped.sleeps.length, 1);
  assert.ok(clamped.sleeps[0] >= 29_900 && clamped.sleeps[0] <= 30_000, `expected 30s clamped sleep, got ${clamped.sleeps[0]}ms`);

  const defaultInterval = watch([pending, ready], { args: [] });
  assert.equal(defaultInterval.code, 0, defaultInterval.out + defaultInterval.err);
  assert.equal(defaultInterval.sleeps.length, 1);
  assert.ok(defaultInterval.sleeps[0] >= 59_900 && defaultInterval.sleeps[0] <= 60_000, `expected 60s default sleep, got ${defaultInterval.sleeps[0]}ms`);

  const custom = watch([pending, ready], { args: ["--interval", "45"] });
  assert.equal(custom.code, 0, custom.out + custom.err);
  assert.equal(custom.sleeps.length, 1);
  assert.ok(custom.sleeps[0] >= 44_900 && custom.sleeps[0] <= 45_000, `expected 45s custom sleep, got ${custom.sleeps[0]}ms`);
});

test("resolved review threads with newer non-author severity or human replies surface and clear on PR-author reply", () => {
  const baseState = {
    pullRequest: open({ author: { __typename: "User", login: "fitchmultz" } }),
    checkRuns: [...ciJobs("success"), ...reviewersPassed()],
    runs: [ciRun("pull_request")],
    workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
  };
  const rootGreptile = {
    id: "PRRC_root_1",
    fullDatabaseId: "3001",
    commit: { oid: OLD },
    originalCommit: { oid: OLD },
    author: { __typename: "Bot", login: "greptile-apps" },
    body: '<img alt="P1" src="https://img.shields.io/badge/P1-red" /> Stale root finding on older commit.',
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3001",
    createdAt: "2026-11-20T01:00:00Z",
    outdated: true,
  };
  const authorEarlyResolveReply = {
    id: "PRRC_author_1",
    fullDatabaseId: "3002",
    commit: { oid: OLD },
    originalCommit: { oid: OLD },
    author: { __typename: "User", login: "fitchmultz" },
    body: "Fixed in 11a9aa0.",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3002",
    createdAt: "2026-11-20T01:05:00Z",
    outdated: true,
  };
  const tarsBlocksReply = {
    id: "PRRC_tars_1",
    fullDatabaseId: "3003",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "Bot", login: "tars-reviewer" },
    body: "**blocks · high**\nStill missing authorization check on workspace lookup.",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3003",
    createdAt: "2026-11-20T01:15:00Z",
    outdated: false,
  };
  const greptileP1Reply = {
    id: "PRRC_greptile_2",
    fullDatabaseId: "3004",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "Bot", login: "greptile-apps" },
    body: '<img alt="P1" src="https://img.shields.io/badge/P1-red" /> Same bug remains on line 88.',
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3004",
    createdAt: "2026-11-20T01:16:00Z",
    outdated: false,
  };
  const makeResolved = (id, path, line, comments, { rootComment = comments[0], totalCount = comments.length } = {}) => ({
    id,
    isResolved: true,
    isOutdated: false,
    path,
    line,
    originalLine: line,
    rootComment: { nodes: [rootComment] },
    comments: { totalCount, nodes: comments },
  });

  // 1. Resolved thread with newer TARS `blocks · high` reply surfaces in watch-pr and pr-threads --list.
  const tarsThread = makeResolved("PRRT_tars_resurfaced", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    tarsBlocksReply,
  ]);
  const blockedTars = watch([{ ...baseState, threads: [tarsThread] }]);
  assert.equal(blockedTars.code, 3, blockedTars.out);
  assert.equal(blockedTars.lines[0], "BLOCKED: 1 resolved review thread with a new reply");
  assert.ok(blockedTars.lines.includes("unresolved review threads: 0 (+1 resolved with new reply)"), blockedTars.out);
  assert.ok(
    blockedTars.lines.includes(
      `  app/auth.ts:88 @tars-reviewer [resolved, new reply] [${HEAD.slice(0, 7)} head, 2026-11-20T01:15:00Z, blocks]: **blocks · high** Still missing authorization check on workspace lookup.`,
    ),
    blockedTars.out,
  );
  assert.doesNotMatch(blockedTars.out, /Stale root finding/);

  const listedTars = runThreads([{ ...baseState, threads: [tarsThread] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list"],
  });
  assert.equal(listedTars.code, 0, listedTars.err);
  assert.match(listedTars.out, /^unresolved threads: 0 \(\+1 resolved with new reply\)$/m);
  assert.match(
    listedTars.out,
    /PRRT_tars_resurfaced\s+app\/auth\.ts:88\s+@tars-reviewer\s+abe04d4 \(head\)\s+2026-11-20T01:15:00Z\s+\[blocks\]\s+\[resolved, new reply\]\s+\(3 comments\)/,
  );
  assert.match(listedTars.out, /url: https:\/\/github\.com\/fitchmultz\/pi\/pull\/418#discussion_r3003/);
  assert.match(listedTars.out, /snippet: \*\*blocks · high\*\* Still missing authorization check/);
  assert.doesNotMatch(listedTars.out, /Stale root finding/);

  const listedTarsJson = runThreads([{ ...baseState, threads: [tarsThread] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list", "--json"],
  });
  assert.equal(listedTarsJson.code, 0, listedTarsJson.err);
  const tarsJson = JSON.parse(listedTarsJson.out);
  assert.equal(tarsJson.unresolvedCount, 0);
  assert.equal(tarsJson.resurfacedCount, 1);
  assert.equal(tarsJson.threads.length, 1);
  assert.equal(tarsJson.threads[0].hasNewReply, true);
  assert.equal(tarsJson.threads[0].latestComment.id, "PRRC_tars_1");

  // Greptile P1 badge reply on a resolved thread also surfaces.
  const greptileThread = makeResolved("PRRT_greptile_resurfaced", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    greptileP1Reply,
  ]);
  const blockedGreptile = watch([{ ...baseState, threads: [greptileThread] }]);
  assert.equal(blockedGreptile.code, 3, blockedGreptile.out);
  assert.match(
    blockedGreptile.out,
    /app\/auth\.ts:88 @greptile-apps \[resolved, new reply\] \[abe04d4 head, 2026-11-20T01:16:00Z, p1\]: Same bug remains on line 88\./,
  );

  // 2. A later PR-author reply on the resolved thread clears the re-surfaced status automatically.
  const authorClearedReply = {
    id: "PRRC_author_2",
    fullDatabaseId: "3005",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "User", login: "fitchmultz" },
    body: "Added the workspace authorization check in abe04d4.",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3005",
    createdAt: "2026-11-20T01:20:00Z",
    outdated: false,
  };
  const clearedThread = makeResolved("PRRT_tars_resurfaced", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    tarsBlocksReply,
    authorClearedReply,
  ]);
  const clearedWatch = watch([{ ...baseState, threads: [clearedThread] }]);
  assert.equal(clearedWatch.code, 0, clearedWatch.out);
  assert.equal(clearedWatch.lines[0], "READY");

  const clearedList = runThreads([{ ...baseState, threads: [clearedThread] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list"],
  });
  assert.equal(clearedList.code, 0, clearedList.err);
  assert.match(clearedList.out, /^unresolved threads: 0$/m);
  assert.doesNotMatch(clearedList.out, /PRRT_tars_resurfaced/);

  // 3. Polite bot confirmation without a severity tag (even quoting the old severity) does NOT block.
  const politeBotReply = {
    id: "PRRC_bot_ok",
    fullDatabaseId: "3006",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "Bot", login: "greptile-apps" },
    body: "> **blocks · high** Still missing authorization check.\n\nLooks good now — verified fixed!",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3006",
    createdAt: "2026-11-20T01:25:00Z",
    outdated: false,
  };
  const politeThread = makeResolved("PRRT_bot_ok", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    politeBotReply,
  ]);
  const politeWatch = watch([{ ...baseState, threads: [politeThread] }]);
  assert.equal(politeWatch.code, 0, politeWatch.out);
  assert.equal(politeWatch.lines[0], "READY");

  // 4. Newer human reviewer reply on a resolved thread surfaces even without a severity tag.
  const humanReply = {
    id: "PRRC_human_1",
    fullDatabaseId: "3007",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "User", login: "teammate" },
    body: "Hold on — what if workspaceId is undefined for personal accounts?",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3007",
    createdAt: "2026-11-20T01:30:00Z",
    outdated: false,
  };
  const humanThread = makeResolved("PRRT_human_resurfaced", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    humanReply,
  ]);
  const blockedHuman = watch([{ ...baseState, threads: [humanThread] }]);
  assert.equal(blockedHuman.code, 3, blockedHuman.out);
  assert.equal(blockedHuman.lines[0], "BLOCKED: 1 resolved review thread with a new reply");
  assert.ok(
    blockedHuman.lines.includes(
      `  app/auth.ts:88 @teammate [resolved, new reply] [${HEAD.slice(0, 7)} head, 2026-11-20T01:30:00Z]: Hold on — what if workspaceId is undefined for personal accounts?`,
    ),
    blockedHuman.out,
  );
});

test("EXIT.reviewerRejected surfaces the failing or skipped reviewer check run URL", () => {
  const greptilePass = {
    user: { login: "greptile-apps[bot]" },
    updated_at: "2026-11-10T16:30:56Z",
    body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
  };
  const neutralReviewerCheck = {
    ...check("Review bot", "neutral"),
    details_url: "https://workos.com",
    html_url: "https://github.com/acme/app/runs/987654321",
  };
  const rejected = watch([{
    pullRequest: open(),
    checkRuns: [check("build", "success"), neutralReviewerCheck],
    comments: [greptilePass],
  }], { repo: "acme/app" });
  assert.equal(rejected.code, 8, rejected.out);
  assert.equal(rejected.lines[0], `BLOCKED: Review bot did not sign off: neutral on ${HEAD.slice(0, 7)}, not a sign-off`);
  assert.ok(
    rejected.lines.includes(
      `  Review bot: neutral on ${HEAD.slice(0, 7)}, not a sign-off https://github.com/acme/app/runs/987654321`,
    ),
    rejected.out,
  );
});

test("--sha follows a newly observed commit when head moves from pre-push A to amended/new commit C", () => {
  const REQUESTED_SHA = "13cdff5888888888888888888888888888888888";
  const AMENDED_HEAD = "288112b999999999999999999999999999999999";
  const prePush = {
    pullRequest: open({ headRefOid: OLD }),
    checkRuns: [check(DURABLE, "failure"), check(CURSOR, "success")],
  };
  const amendedBlocked = {
    pullRequest: open({ headRefOid: AMENDED_HEAD }),
    checkRuns: reviewersPassed(),
    threads: [thread("src/worker.ts", 55, "**blocks · high** Unchecked null on amended head.")],
  };

  // Poll 1 sees stale pre-push OLD; poll 2 sees AMENDED_HEAD (!== REQUESTED_SHA).
  // Must log the move and evaluate AMENDED_HEAD immediately instead of spinning to --timeout.
  const blockedOnAmended = watch([prePush, amendedBlocked], {
    args: ["--sha", REQUESTED_SHA.slice(0, 7), "--interval", "60", "--timeout", "3600"],
  });
  assert.equal(blockedOnAmended.code, 3, blockedOnAmended.out);
  assert.equal(blockedOnAmended.sleeps.length, 1);
  assert.deepEqual(
    blockedOnAmended.lines.slice(0, 2).map((line) => line.replace(/^\S+ /, "")),
    [
      `waiting for the head to reach ${REQUESTED_SHA.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
      `head moved from ${OLD.slice(0, 7)} to ${AMENDED_HEAD.slice(0, 7)} while waiting for ${REQUESTED_SHA.slice(0, 7)}; following ${AMENDED_HEAD.slice(0, 7)}`,
    ],
  );
  assert.equal(verdict(blockedOnAmended)[0], "BLOCKED: 1 unresolved review thread");
  assert.equal(
    verdict(blockedOnAmended)[2],
    `commit: ${AMENDED_HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`,
  );

  // Same supersede path when C is green -> READY on C without hanging.
  const amendedReady = {
    pullRequest: open({ headRefOid: AMENDED_HEAD }),
    checkRuns: reviewersPassed(),
  };
  const readyOnAmended = watch([prePush, amendedReady], {
    args: ["--sha", REQUESTED_SHA, "--interval", "60", "--timeout", "3600"],
  });
  assert.equal(readyOnAmended.code, 0, readyOnAmended.out);
  assert.equal(verdict(readyOnAmended)[0], "READY");
  assert.equal(
    verdict(readyOnAmended)[2],
    `commit: ${AMENDED_HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`,
  );

  // --once remains deterministic and honest whenever current head !== --sha.
  const onceOnAmended = watch([amendedReady], { args: ["--sha", REQUESTED_SHA, "--once"] });
  assert.equal(onceOnAmended.code, 5);
  assert.equal(onceOnAmended.lines[0], `BLOCKED: not ready; waiting for: the head to reach ${REQUESTED_SHA.slice(0, 7)}`);
});

test("check-based TARS review matches `TARS review (<baseRef>)` on stacked PRs and stays protected under --required-checks-only", () => {
  const BASE = "readonly-main-followup";
  const SUFFIXED = `TARS review (${BASE})`;
  const stackedConfig = {
    "*": { gh: "gh-work" },
    "workos/alto": {
      mergeWithoutApproval: true,
      reviewers: [{ name: "TARS review", check: "TARS review" }],
    },
  };
  const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Depot CI / verify" }] } }];
  const pr = open({ url: "https://github.com/workos/alto/pull/3488", baseRefName: BASE });

  // 1. Passed on suffixed check -> READY.
  const passed = watch([{
    pullRequest: pr,
    rules,
    checkRuns: [check("Depot CI / verify", "success"), check(SUFFIXED, "success")],
  }], { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] });
  assert.equal(passed.code, 0, passed.out);
  assert.equal(passed.lines[0], "READY");
  assert.ok(passed.lines.includes(`  TARS review: passed on ${HEAD.slice(0, 7)}`));

  // 2. Pending on suffixed check -> protected even under --required-checks-only (waits, exit 5).
  const pending = watch([{
    pullRequest: pr,
    rules,
    checkRuns: [
      check("Depot CI / verify", "success"),
      check(SUFFIXED, null, 4401, "in_progress"),
      check("Optional Bench", null, 4402, "in_progress"),
    ],
  }], { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] });
  assert.equal(pending.code, 5, pending.out);
  assert.match(pending.lines[0], /TARS review: running on abe04d4/);
  assert.ok(pending.lines.includes("  optional (ignored): Optional Bench (in_progress)"));

  // 3. Failed or cancelled on suffixed check -> fail-closed even under --required-checks-only.
  const failedCheck = {
    ...check(SUFFIXED, "failure", 4403),
    html_url: "https://github.com/workos/alto/runs/777001",
  };
  const failed = watch([{
    pullRequest: pr,
    rules,
    checkRuns: [check("Depot CI / verify", "success"), failedCheck],
  }], { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] });
  assert.equal(failed.code, 4, failed.out);
  assert.ok(failed.lines.includes(`  TARS review: failure on ${HEAD.slice(0, 7)} https://github.com/workos/alto/runs/777001`));

  const cancelled = watch([{
    pullRequest: pr,
    rules,
    checkRuns: [check("Depot CI / verify", "success"), check(SUFFIXED, "cancelled", 4404)],
  }], { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] });
  assert.equal(cancelled.code, 4, cancelled.out);

  // 4. Skipped/neutral on suffixed check -> rejected (exit 8) with check run link.
  const skippedCheck = {
    ...check(SUFFIXED, "skipped", 4405),
    html_url: "https://github.com/workos/alto/runs/777002",
  };
  const skipped = watch([{
    pullRequest: pr,
    rules,
    checkRuns: [check("Depot CI / verify", "success"), skippedCheck],
  }], { repo: "workos/alto", config: stackedConfig, args: ["--once"] });
  assert.equal(skipped.code, 8, skipped.out);
  assert.equal(skipped.lines[0], `BLOCKED: TARS review did not sign off: skipped on ${HEAD.slice(0, 7)}, not a sign-off`);
  assert.ok(
    skipped.lines.includes(`  TARS review: skipped on ${HEAD.slice(0, 7)}, not a sign-off https://github.com/workos/alto/runs/777002`),
  );

  // 5. A suffix for a DIFFERENT branch does NOT satisfy the reviewer rule.
  const wrongBase = watch([{
    pullRequest: pr,
    checkRuns: [check("Depot CI / verify", "success"), check("TARS review (unrelated-branch)", "success")],
  }], { repo: "workos/alto", config: stackedConfig, args: ["--once"] });
  assert.equal(wrongBase.code, 5, wrongBase.out);
  assert.match(wrongBase.lines[0], /TARS review: not started on abe04d4/);
});

test("retargeting ignores only an old-base cancellation backed by an active-base reviewer check", () => {
  const rule = { name: "TARS review", check: "TARS review" };
  const config = { "*": { reviewers: [rule] } };
  const oldName = "TARS review (feature)";
  const before = { pullRequest: open({ baseRefName: "feature" }), checkRuns: [check(oldName, null)] };
  const stale = check(oldName, "cancelled");
  const fresh = check("TARS review", "success");
  const after = { pullRequest: open(), checkRuns: [stale, fresh] };
  const retargeted = watch([before, after], { config, args: ["--timeout", "120"] });
  assert.equal(retargeted.code, 0, retargeted.out);
  assert.ok(retargeted.lines.includes(`  optional (ignored): ${oldName} (cancelled)`));
  const matrix = { ...stale, name: "TARS review (linux)" };
  const oldRun = { ...ciRun("pull_request"), name: "Review", check_suite_id: matrix.check_suite.id };
  const newRun = { ...oldRun, id: oldRun.id + 1, check_suite_id: fresh.check_suite.id };
  const rerun = watch([{ ...after, checkRuns: [stale, fresh], runs: [oldRun, newRun] }], { config });
  assert.equal(rerun.code, 0, rerun.out);
  for (const stillBlocking of [
    { ...after, checkRuns: [stale] },
    { ...after, checkRuns: [stale, { ...fresh, id: stale.id - 1 }] },
    { ...after, checkRuns: [check(oldName, "failure"), fresh] },
    { ...after, branch: { protection: { required_status_checks: { contexts: [oldName] } } } },
    { ...after, checkRuns: [{ ...matrix, app: { slug: "unrelated" } }, fresh] },
    { ...after, checkRuns: [matrix, fresh], runs: [oldRun, { ...newRun, name: "Other", path: ".github/workflows/other.yml" }] },
    { ...after, checkRuns: [matrix, { ...fresh, check_suite: matrix.check_suite }], runs: [oldRun] },
  ]) {
    const blocked = watch([stillBlocking], { config });
    assert.equal(blocked.code, 4, blocked.out);
  }
});

test("check reviewers cap a missing or stuck check without waiving GitHub-required checks", () => {
  const name = "TARS review";
  const rule = { name, check: name, timeoutSeconds: 45 };
  const config = { "*": { reviewers: [rule] } };
  const branchRequiring = (...contexts) => ({ protection: { required_status_checks: { contexts } } });
  const absent = { pullRequest: open(), branch: branchRequiring(name), checkRuns: [check("lint", "success")] };
  const running = { ...absent, checkRuns: [...absent.checkRuns, check(name, null)] };
  const args = ["--interval", "400", "--timeout", "800"];
  for (const [pendingReason, snapshot] of [["not started", absent], ["running", running]]) {
    const watched = watch([snapshot], { config, args });
    assert.equal(watched.code, 9, watched.out);
    assert.match(verdict(watched)[0], new RegExp(`^UNKNOWN: TARS review: no review on abe04d4 after 45 s \\(timeout 45 s; ${pendingReason} on abe04d4\\)$`));
    assert.equal(watched.sleeps.length, 1);
    assert.ok(watched.sleeps[0] > 44_000 && watched.sleeps[0] <= 45_000, JSON.stringify(watched.sleeps));
    if (pendingReason === "not started") {
      assert.ok(watched.lines.includes(`expected checks: not registered: 1 required check not reported (${name})`));
    }

    const buildWaiting = {
      ...snapshot, branch: branchRequiring(name, "build"),
      checkRuns: [...snapshot.checkRuns, ...(pendingReason === "running" ? [check("build", null)] : [])],
    };
    const buildDone = { ...buildWaiting, checkRuns: [...snapshot.checkRuns, check("build", "success")] };
    const waitedForBuild = watch([buildWaiting, buildDone], { config, args });
    assert.equal(waitedForBuild.code, 9, waitedForBuild.out);
    assert.match(verdict(waitedForBuild)[0], /after 400 s \(timeout 45 s;/);
    assert.deepEqual(waitedForBuild.sleeps, [400_000]);
  }

  const withoutProtection = { ...absent, branch: undefined };
  const draft = watch([{ ...withoutProtection, pullRequest: open({ isDraft: true }) }], { config, args });
  assert.equal(draft.code, 6, draft.out);
  assert.deepEqual(draft.sleeps, []);
  const untimed = watch([withoutProtection], {
    config: { "*": { reviewers: [{ name, check: name }] } }, args: ["--timeout", "60"],
  });
  assert.equal(untimed.code, 5, untimed.out);
  assert.match(verdict(untimed)[0], /timed out after 60 s; waiting for: TARS review: not started/);
});

test("a timed-out check reviewer does not keep a missing workflow waiting indefinitely", () => {
  const name = "TARS review";
  const watched = watch([{
    pullRequest: open(),
    workflows: { "ci.yml": "on: pull_request\njobs: {}" },
    checkRuns: [check("lint", "success"), check(name, null)],
  }], {
    config: { "*": { reviewers: [{ name, check: name, timeoutSeconds: 45 }] } },
    args: ["--interval", "400", "--timeout", "800"],
  });
  assert.equal(watched.code, 9, watched.out);
  assert.match(verdict(watched)[0], /^UNKNOWN: no run of 1 workflow \(ci.yml\) after 300 s; TARS review: no review/);
});

test("Greptile's excluded-author notice satisfies review and does not block pr-threads", () => {
  const author = { __typename: "Bot", login: "greptile-apps[bot]" };
  const exclude = "<!-- greptile-status -->\nPR author is in the excluded authors list.";
  const state = {
    pullRequest: open({ author: { __typename: "Bot", login: "dependabot[bot]" } }),
    checkRuns: [check("Review bot", "success")],
    comments: [{ user: { login: author.login }, updated_at: "2026-11-24T12:00:00Z", body: exclude }],
    issueComments: [
      { id: "IC_notice", author, body: exclude },
      { id: "IC_status", author, body: "<!-- greptile-status -->\n**medium**: Review status summary" },
    ],
  };
  const skipped = watch([state], { repo: "acme/app", args: ["--once", "--json"] });
  assert.equal(skipped.code, 0, skipped.out);
  const payload = JSON.parse(skipped.out);
  assert.deepEqual(payload.reviewers[0], { name: "Greptile", state: "passed", text: "skipped (excluded author)" });
  assert.deepEqual(payload.unaddressedComments, []);
  const listed = runThreads([state], { args: ["418", "--repo", "acme/app", "--json"] });
  assert.equal(listed.code, 0, listed.err);
  assert.equal(JSON.parse(listed.out).unaddressedCommentCount, 0);

  const wrongAuthor = watch([{ ...state, comments: [{ ...state.comments[0], user: { login: "another[bot]" } }] }],
    { repo: "acme/app" });
  assert.equal(wrongAuthor.code, 5, wrongAuthor.out);
  assert.match(verdict(wrongAuthor)[0], /Greptile: no review found$/);
});

test("a newer Greptile status supersedes the old score, but quoted status markers do not hide findings", () => {
  const author = { __typename: "Bot", login: "greptile-apps[bot]" };
  const state = {
    pullRequest: open({ author: { login: "contributor" } }),
    checkRuns: [check("Review bot", "success")],
    comments: [
      { user: { login: author.login }, updated_at: "2026-11-24T12:00:00Z", body: `Confidence Score: 5/5\n/commit/${HEAD}` },
      { user: { login: author.login }, updated_at: "2026-11-24T12:01:00Z", body: " \n<!-- GREPTILE-status-->\nReview in progress." },
    ],
  };
  const waiting = watch([state], { repo: "acme/app" });
  assert.equal(waiting.code, 5, waiting.out);
  assert.match(verdict(waiting)[0], /Greptile: review in progress$/);

  for (const [findingAuthor, body] of [
    [{ __typename: "Bot", login: "another[bot]" }, "<!-- greptile-status -->\n**blocks · high**: The status marker is quoted above."],
    [author, "**blocks · high**: This finding quotes `<!-- greptile-status -->`."],
  ]) {
    const blocked = watch([{ ...state, issueComments: [{ id: "IC_finding", author: findingAuthor, body }] }], { repo: "acme/app" });
    assert.equal(blocked.code, 3, blocked.out);
    assert.match(verdict(blocked)[0], /unaddressed PR comment/);
  }
});

test("silent text-based reviewers (Greptile) enforce the 600s per-head stall cap without aborting CI early or breaking --once", () => {
  const greptileOn = (sha, score = "5/5") => ({
    user: { login: "greptile-apps[bot]" },
    updated_at: "2026-11-10T16:30:56Z",
    body: `Confidence Score: ${score} (https://github.com/acme/app/commit/${sha})`,
  });
  const ciPending = {
    pullRequest: open({ url: "https://github.com/acme/app/pull/3481" }),
    checkRuns: [check("Review bot", "success"), check("Depot CI / verify", null, 5001, "in_progress")],
  };
  const ciGreenNoGreptile = {
    pullRequest: open({ url: "https://github.com/acme/app/pull/3481" }),
    checkRuns: [check("Review bot", "success"), check("Depot CI / verify", "success")],
    comments: [],
  };
  const ciGreenStaleGreptile = {
    ...ciGreenNoGreptile,
    comments: [greptileOn(OLD, "5/5")],
  };
  const ciGreenSignedGreptile = {
    ...ciGreenNoGreptile,
    comments: [greptileOn(HEAD, "5/5")],
  };

  // Test 8: --once (and --once --json) on a brand-new commit (elapsedOnHead === 0) stays pending (exit 5), never UNKNOWN.
  const onceFresh = watch([ciGreenNoGreptile], { repo: "acme/app", args: ["--once"] });
  assert.equal(onceFresh.code, 5, onceFresh.out);
  assert.equal(onceFresh.lines[0], "BLOCKED: not ready; waiting for: Greptile: no review found");

  const onceFreshJson = JSON.parse(watch([ciGreenStaleGreptile], { repo: "acme/app", args: ["--once", "--json"] }).out);
  assert.equal(onceFreshJson.exitCode, 5);
  assert.equal(onceFreshJson.kind, "blocked");
  assert.equal(onceFreshJson.reviewers.find((r) => r.name === "Greptile").state, "pending");
  assert.equal(onceFreshJson.reviewers.find((r) => r.name === "Greptile").timeoutSeconds, 600);

  // Test 3: Greptile signing off within 600s (at poll 5 = 240s) -> READY (exit 0).
  const signedWithinCap = watch(
    [ciPending, ciGreenNoGreptile, ciGreenNoGreptile, ciGreenNoGreptile, ciGreenSignedGreptile],
    { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
  );
  assert.equal(signedWithinCap.code, 0, signedWithinCap.out);
  assert.equal(verdict(signedWithinCap)[0], "READY");
  assert.equal(signedWithinCap.sleeps.length, 4);

  // Test 4 & Test 7a: CI green at 3 min (poll 4 = 180s) + Greptile stall ("5/5 on <olderSha>, not on this commit")
  // -> exits at 600s (not 3600s!) with UNKNOWN (exit 9), and logs a 300s heartbeat while waiting unchanged.
  const ciGreenAt3MinStale = watch(
    [
      { ...ciPending, comments: [greptileOn(OLD, "5/5")] }, // 0s
      { ...ciPending, comments: [greptileOn(OLD, "5/5")] }, // 60s
      { ...ciPending, comments: [greptileOn(OLD, "5/5")] }, // 120s
      ciGreenStaleGreptile, // 180s onward (repeats)
    ],
    { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
  );
  assert.equal(ciGreenAt3MinStale.code, 9, ciGreenAt3MinStale.out);
  const totalSimulatedSeconds = ciGreenAt3MinStale.sleeps.reduce((sum, ms) => sum + ms, 0) / 1000;
  assert.ok(totalSimulatedSeconds >= 599 && totalSimulatedSeconds <= 601, `expected ~600s wait, got ${totalSimulatedSeconds}s`);
  assert.match(
    verdict(ciGreenAt3MinStale)[0],
    /^UNKNOWN: Greptile: no review on abe04d4 after 60\d s \(timeout 600 s; 5\/5 on 11a9aa0, not on this commit\)$/,
  );
  // Waiting text stopped changing at 180s; 300s later (480s) a heartbeat pulse was logged.
  assert.ok(
    ciGreenAt3MinStale.lines.some((line) => /waiting on abe04d4: Greptile: 5\/5 on 11a9aa0, not on this commit \(\d+ s elapsed\)$/.test(line)),
    `expected 300s heartbeat line in:\n${ciGreenAt3MinStale.out}`,
  );

  // Test 7b: "no review found" stall state also exits 9 at 600s with UNKNOWN.
  const noReviewStall = watch([ciGreenNoGreptile], {
    repo: "acme/app",
    args: ["--interval", "60", "--timeout", "3600"],
  });
  assert.equal(noReviewStall.code, 9, noReviewStall.out);
  assert.match(
    verdict(noReviewStall)[0],
    /^UNKNOWN: Greptile: no review on abe04d4 after 60\d s \(timeout 600 s; no review found\)$/,
  );

  // Test 5: CI green at 12 min (poll 13 = 720s) + Greptile stall -> does NOT abort at 10 min while CI is pending;
  // exits immediately on poll 13 (12 sleeps = ~720s) with 0s extra delay once CI settles.
  const ciGreenAt12Min = watch(
    [...Array.from({ length: 12 }, () => ciPending), ciGreenNoGreptile],
    { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
  );
  assert.equal(ciGreenAt12Min.code, 9, ciGreenAt12Min.out);
  assert.equal(ciGreenAt12Min.sleeps.length, 12);
  assert.match(
    verdict(ciGreenAt12Min)[0],
    /^UNKNOWN: Greptile: no review on abe04d4 after 72\d s \(timeout 600 s; no review found\)$/,
  );

  // Test 6: Head SHA advancing mid-watch (at 8 min = poll 9, OLD -> HEAD) resets headFirstSeenAt,
  // giving the new head a full fresh 600s window instead of expiring 2 min later at 600s total.
  const oldNoGreptile = {
    pullRequest: open({ url: "https://github.com/acme/app/pull/3481", headRefOid: OLD }),
    checkRuns: [check("Review bot", "success"), check("Depot CI / verify", "success")],
    comments: [],
  };
  const headResetThenPass = watch(
    [
      ...Array.from({ length: 8 }, () => oldNoGreptile), // 0s..420s on OLD (8 polls = 480s before poll 9)
      ...Array.from({ length: 4 }, () => ciGreenNoGreptile), // 480s..660s on HEAD (only 0s..180s on HEAD!)
      ciGreenSignedGreptile, // 720s total (240s on HEAD < 600s cap) -> READY!
    ],
    { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
  );
  assert.equal(headResetThenPass.code, 0, headResetThenPass.out);
  assert.equal(verdict(headResetThenPass)[0], "READY");
  assert.equal(
    verdict(headResetThenPass)[2],
    `commit: ${HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`,
  );

  // Actionable blockers (threads, failing checks, conflicts) still take precedence over a timed-out text reviewer.
  const threadAfterStall = watch(
    [...Array.from({ length: 10 }, () => ciPending), { ...ciGreenNoGreptile, threads: [thread("src/a.ts", 10, "Fix leak")] }],
    { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
  );
  assert.equal(threadAfterStall.code, 3, threadAfterStall.out);
  assert.equal(verdict(threadAfterStall)[0], "BLOCKED: 1 unresolved review thread");
});

test("optionalChecks settles named advisory checks on stacked branches and mergeQueueEntry tracks merge-queue outcomes", () => {
  const QUEUE_SHA = "4bb79d38ac92ef62b2d35f24b8a1ec284941db97";
  const altoConfig = {
    "*": { gh: "gh-work" },
    "workos/alto": {
      mergeWithoutApproval: true,
      optionalChecks: ["TARS verification task"],
      reviewers: [{ name: "TARS review", check: "TARS review" }],
    },
  };
  const stackedPr = open({ url: "https://github.com/workos/alto/pull/3482", baseRefName: "stacked-feature" });

  // 1. optionalChecks ignores pending "TARS verification task" even when GitHub declares 0 required checks on stacked branch.
  const stackedReady = watch([{
    pullRequest: stackedPr,
    rules: [],
    checkRuns: [
      check("Depot CI / verify", "success"),
      check("TARS review (stacked-feature)", "success"),
      check("TARS verification task", null, 7001, "in_progress"),
    ],
  }], { repo: "workos/alto", config: altoConfig, args: ["--once"] });
  assert.equal(stackedReady.code, 0, stackedReady.out);
  assert.ok(stackedReady.lines.includes("  optional (ignored): TARS verification task (in_progress)"));

  // Explicit failure of an optionalCheck still blocks with exit 4.
  const stackedOptFailed = watch([{
    pullRequest: stackedPr,
    rules: [],
    checkRuns: [
      check("Depot CI / verify", "success"),
      check("TARS review (stacked-feature)", "success"),
      check("TARS verification task", "failure", 7002),
    ],
  }], { repo: "workos/alto", config: altoConfig, args: ["--once"] });
  assert.equal(stackedOptFailed.code, 4, stackedOptFailed.out);

  // 2. Merge queue: waits while AWAITING_CHECKS, then exits 0 (MERGED) when GitHub merges it.
  const inQueue = {
    pullRequest: open({
      url: "https://github.com/workos/alto/pull/3482",
      mergeQueueEntry: { id: "MQE_1", state: "AWAITING_CHECKS", position: 1, headCommit: { oid: QUEUE_SHA } },
    }),
    checkRuns: [check("Depot CI / verify", "success"), check("TARS review", "success")],
  };
  const merged = {
    pullRequest: open({
      url: "https://github.com/workos/alto/pull/3482",
      state: "MERGED",
      mergedAt: "2026-12-03T20:45:00Z",
      mergeCommit: { oid: QUEUE_SHA },
    }),
  };
  const queueLanded = watch([inQueue, merged], {
    repo: "workos/alto",
    config: altoConfig,
    args: ["--interval", "60"],
  });
  assert.equal(queueLanded.code, 0, queueLanded.out);
  assert.match(queueLanded.lines[0], /waiting on abe04d4: merge queue \(#1, AWAITING_CHECKS on 4bb79d3\)$/);
  assert.equal(verdict(queueLanded)[0], "MERGED");

  // 3. Merge queue ejection on same head surfaces failed queue-commit checks instead of falsely returning READY.
  const ejectedWithQueueFailure = {
    pullRequest: open({ url: "https://github.com/workos/alto/pull/3482", mergeQueueEntry: null }),
    queueHead: QUEUE_SHA,
    checkRuns: [check("Depot CI / verify", "success"), check("TARS review", "success")],
    queueCheckRuns: [check("Depot CI / local-stack", "failure", 7010)],
  };
  const ejected = watch([inQueue, ejectedWithQueueFailure], {
    repo: "workos/alto",
    config: altoConfig,
    args: ["--interval", "60"],
  });
  assert.equal(ejected.code, 4, ejected.out);
  assert.equal(verdict(ejected)[0], "BLOCKED: ejected from merge queue: 1 check failed on queue commit 4bb79d3");
  assert.ok(verdict(ejected).some((line) => line.includes("failed: [merge queue] Depot CI / local-stack (failure)")));

  // 4. Transient 502 reading the queue commit retries instead of silently collapsing exit 4 into exit 6;
  //    an explicit 404 (GC'd queue commit) still settles cleanly as exit 6.
  const transientQueue502 = {
    ...ejectedWithQueueFailure,
    fail: { endpoint: `/commits/${QUEUE_SHA}/check-runs`, status: 502, stderr: "gh: HTTP 502: Bad Gateway" },
  };
  const retriedEjection = watch([inQueue, transientQueue502, ejectedWithQueueFailure], {
    repo: "workos/alto",
    config: altoConfig,
    args: ["--interval", "60"],
  });
  assert.equal(retriedEjection.code, 4, retriedEjection.out);
  assert.match(retriedEjection.out, /retry 1\/5:.*HTTP 502/);
  assert.equal(verdict(retriedEjection)[0], "BLOCKED: ejected from merge queue: 1 check failed on queue commit 4bb79d3");

  const missingQueueCommit = {
    ...ejectedWithQueueFailure,
    fail: { endpoint: `/commits/${QUEUE_SHA}/check-runs`, status: 404, body: { message: "No commit found" }, stderr: "gh: HTTP 404" },
  };
  const missingEjection = watch([inQueue, missingQueueCommit], {
    repo: "workos/alto",
    config: altoConfig,
    args: ["--interval", "60"],
  });
  assert.equal(missingEjection.code, 6, missingEjection.out);
  assert.equal(verdict(missingEjection)[0], "BLOCKED: ejected from merge queue before merging (queue commit 4bb79d3)");
});
