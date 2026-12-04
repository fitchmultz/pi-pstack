import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createGhClient } from "../skills/watch-pr/scripts/gh-client.mjs";

const scripts = new URL("../skills/watch-pr/scripts/", import.meta.url);
const fake = readFileSync(new URL("./fixtures/pr-logs-cli.mjs", import.meta.url), "utf8");
const fakeClock = new URL("./fixtures/fast-clock.mjs", import.meta.url).href;
const sha = "78acb52e0c871e5593e7be549be5c616d1ebbb63";
const org = "0m123work0";
const runId = "0depotrun0";
const workflowId = "0workflow0";
const jobId = "0depotjob0";
const jobId2 = "0depotjob2";
const attemptId = "0attempt01";
const attemptId2 = "0attempt02";
const depotUrl = `https://depot.dev/orgs/${org}/workflows/${workflowId}`;
const depotJobUrl = `${depotUrl}?job=${jobId}&repo=acme%2Fapp`;
const depotRunUrl = `https://depot.dev/orgs/${org}/workflows/${runId}`;
const base = "repos/acme/app";
const browser = "https://github.com/acme/app";
const actionsUrl = `${browser}/actions/runs/5101128009`;
const actionsJobId = 15390650321;
const actionsJobUrl = `${actionsUrl}/job/${actionsJobId}`;
const checkId = 15390650325;
const checkId2 = 15390650326;
const annotation = { path: "tests/server.test.ts", start_line: 12, end_line: 12,
  annotation_level: "failure", title: "Test failed", message: "Expected 200, got 500" };

const depotCommand = (...args) => ["ci", ...args, "--org", org, "--output", "json"].join(" ");
const anno = (id) => `${base}/check-runs/${id}/annotations?per_page=100`;
const checkPath = `${base}/commits/${sha}/check-runs?per_page=100`;
const ghLogs = `run view --repo acme/app --job ${actionsJobId} --log-failed`;
const metadata = { run_id: runId, repo: "acme/app", sha: "5aed318a8c17435f5979266a20f462d5afebcc321",
  head_sha: sha, status: "failed", trigger: "pull_request" };
const workflow = { workflow_id: workflowId, workflow_path: "ci.yml", name: "Depot CI", status: "failed" };
const depotJob = (id, attempt, name) => ({
  job_id: id, job_display_name: name, job_key: "ci.yml:tests:matrix-0", status: "failed",
  attempts: [{ attempt_id: attempt, attempt: 1, status: "failed", view_url: `${depotUrl}?job=${id}&attempt=${attempt}` }],
});
const jobs = [depotJob(jobId, attemptId, "test (shard=6)"), depotJob(jobId2, attemptId2, "verify")];
const depotStatus = { org_id: org, run_id: runId, status: "failed", workflows: [{ ...workflow, jobs }] };
const actionsRun = { id: 5101128009, name: "CI", path: ".github/workflows/ci.yml", event: "pull_request", check_suite_id: 420,
  status: "completed", conclusion: "failure", html_url: actionsUrl };
const actionsJob = { id: actionsJobId, name: "test", run_id: actionsRun.id, status: "completed", conclusion: "failure",
  html_url: actionsJobUrl, check_run_url: `https://api.github.com/${base}/check-runs/${actionsJobId}`,
  steps: [
    { number: 1, name: "Check out", status: "completed", conclusion: "success" },
    { number: 2, name: "Run tests", status: "completed", conclusion: "failure" },
  ] };
const check = (id, name, provider, suite, details_url, html_url, conclusion = "failure") => ({
  id, name, app: { slug: provider }, check_suite: { id: suite }, status: "completed", conclusion,
  external_id: provider.startsWith("depot-checks") ? `ci:sr:${"a".repeat(64)}` : "e3829746-0a26-553b-9b39-f2daeab6595c",
  details_url, html_url,
});
const depotCheck = check(checkId, "Depot CI / test (6)", "depot-checks-2", 421, depotJobUrl, `${browser}/runs/${checkId}`);
const secondCheck = check(checkId2, "Depot CI / verify", "depot-checks", 421, `${depotUrl}?job=${jobId2}`, `${browser}/runs/${checkId2}`);
const failedActions = check(actionsJobId, "test", "github-actions", 420, actionsJobUrl, actionsJobUrl);
const passedActions = check(actionsJobId + 1, "lint", "github-actions", 420, actionsUrl, actionsUrl, "success");

function fixture() {
  const gh = {
    graphql: { data: { data: { repository: { pullRequest: { headRefOid: sha } } } } },
    [checkPath]: { data: { check_runs: [depotCheck, secondCheck, failedActions, passedActions] } },
    [`${base}/commits/${sha}/status?per_page=100`]: { data: { statuses: [] } },
    [`${base}/actions/runs?head_sha=${sha}&per_page=100`]: { data: { workflow_runs: [actionsRun] } },
    [`${base}/actions/jobs/${actionsJobId}`]: { data: actionsJob },
    [`${base}/actions/runs/${actionsRun.id}`]: { data: actionsRun },
    [`${base}/actions/runs/${actionsRun.id}/jobs?per_page=100`]: { data: { jobs: [actionsJob] } },
    [`${base}/check-runs/${checkId}`]: { data: depotCheck },
    [anno(checkId)]: { pages: [[annotation], [{ ...annotation, message: "Second page" }]] },
    [anno(checkId2)]: { data: [] },
    [anno(actionsJobId)]: { data: [annotation] },
    [ghLogs]: { text: "test\tRun tests\tfirst log line\ntest\tRun tests\tfailure one\ntest\tRun tests\tfailure two\n" },
  };
  const depot = {
    [depotCommand("workflow", "show", workflowId)]: { data: { org_id: org, run: metadata, workflow, jobs } },
    [depotCommand("workflow", "show", runId)]: { code: 1, stderr: "failed to get workflow: not_found: Workflow not found" },
    [depotCommand("run", "show", runId)]: { data: { org_id: org, ...metadata } },
    [depotCommand("status", runId)]: { data: depotStatus },
  };
  for (const id of [attemptId, attemptId2]) {
    depot[depotCommand("steps", id)] = { data: { attempt_id: id, attempt_status: "failed", available: true,
      steps: [{ number: 20, name: "Run workspace tests", status: "completed", conclusion: "failure" }] } };
    depot[depotCommand("diagnose", "--attempt", id)] = { data: { state: "focused_failure", context: { run_id: runId },
      representative_attempts: [{ attempt_id: id, run_id: runId, error_message: "test failed",
        relevant_lines: ["start test", "assertion failed", "exit 1"].map((content, line_number) => ({
          step_id: "7f8e9d10-3352-4fd6-ab01-044b226ea0de", content, line_number,
        })) }] } };
  }
  depot[depotCommand("diagnose", "--run", runId)] = { data: {
    state: "grouped_failures",
    failure_groups: [{ omitted_representative_count: 0 }],
    representative_attempts: [attemptId, attemptId2].flatMap((id) =>
      depot[depotCommand("diagnose", "--attempt", id)].data.representative_attempts),
  } };
  return { "gh-work": gh, "gh-personal": gh, depot };
}

function run(t, script, args, responses = fixture(), { clock = false, env = {},
  settings = { "*": { gh: "gh-personal" }, acme: { gh: "gh-work" } } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pr-logs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const cli of Object.keys(responses)) {
    writeFileSync(join(dir, cli), `#!${process.execPath}\n${fake}`, { mode: 0o755 });
  }
  const config = join(dir, "watch-pr.json");
  writeFileSync(config, JSON.stringify(settings));
  const responsesPath = join(dir, "fixture.json");
  writeFileSync(responsesPath, JSON.stringify(responses));
  const log = join(dir, "calls.ndjson");
  const sleepLog = join(dir, "sleeps.txt");
  writeFileSync(log, "");
  writeFileSync(sleepLog, "");
  const flags = clock ? ["--import", fakeClock] : [];
  const result = spawnSync(process.execPath, [...flags, fileURLToPath(new URL(script, scripts)), ...args], {
    encoding: "utf8", timeout: 15_000,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, WATCH_PR_CONFIG: config, WATCH_PR_GH: "",
      PR_LOGS_FIXTURE: responsesPath, PR_LOGS_FIXTURE_LOG: log, GH_TOKEN: "ambient", GITHUB_TOKEN: "ambient",
      ...(clock ? { WATCH_PR_SLEEP_LOG: sleepLog } : {}), ...env },
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse),
    sleeps: readFileSync(sleepLog, "utf8").split("\n").filter(Boolean).map(Number) };
}

test("pr-logs selects failed checks on the PR head and prints bounded evidence and exact rerun arguments", (t) => {
  const { status, stdout, stderr, calls } = run(t, "pr-logs.mjs", ["221", "--repo", "acme/app", "--max-lines", "2", "--json"]);
  assert.equal(status, 0, `${stderr}\n${stdout}`);
  const payload = JSON.parse(stdout);
  assert.equal(payload.head, sha);
  assert.equal(payload.pr, `${browser}/pull/221`);
  const [depot, verify, actions] = payload.results;
  assert.equal(payload.results.length, 3);
  assert.equal(depot.name, "Depot CI / test (6)");
  assert.equal(depot.runId, runId);
  assert.deepEqual(depot.annotations.map(({ message }) => message), [annotation.message, "Second page"]);
  assert.deepEqual(depot.jobs[0].failedSteps, ["Run workspace tests"]);
  assert.deepEqual(depot.jobs[0].logTail, ["assertion failed", "exit 1"]);
  assert.deepEqual(depot.rerunCommands, [["depot", "ci", "retry", runId, "--org", org, "--job", jobId]]);
  assert.deepEqual(verify.rerunCommands, [["depot", "ci", "retry", runId, "--org", org, "--job", jobId2]]);
  assert.deepEqual(verify.jobs[0].failedSteps, ["Run workspace tests"]);
  assert.deepEqual(actions.jobs[0].failedSteps, ["Run tests"]);
  assert.deepEqual(actions.jobs[0].logTail, ["test\tRun tests\tfailure one", "test\tRun tests\tfailure two"]);
  assert.deepEqual(actions.rerunCommands, [["gh-work", "run", "rerun", String(actionsRun.id), "--failed", "--repo", "acme/app"]]);
  assert.ok(calls.every(({ cli }) => cli === "gh-work" || cli === "depot"));
  assert.equal(calls.filter(({ key }) => key === depotCommand("workflow", "show", workflowId)).length, 1);
  assert.deepEqual(calls.filter(({ argv }) => argv[1] === "status").map(({ argv }) => argv[2]), [runId]);
  assert.deepEqual(calls.filter(({ argv }) => argv[1] === "diagnose").map(({ key }) => key),
    [depotCommand("diagnose", "--run", runId)]);
  assert.ok(!calls.some(({ argv }) => argv.includes("rerun") || argv.includes("retry")));
});

test("pr-logs resolves check, workflow, and dispatch run URLs and keeps other reports when a log read fails", (t) => {
  const responses = fixture();
  responses["gh-personal"][ghLogs] = { code: 1, stderr: "failed to get job log: expired" };
  const { status, stdout, calls } = run(t, "pr-logs.mjs", [actionsUrl, `${browser}/runs/${checkId}`, depotRunUrl],
    responses, { env: { WATCH_PR_GH: "gh-personal" } });
  assert.equal(status, 7);
  assert.match(stdout, /Failed step: Run tests/);
  assert.match(stdout, /Read failed: gh-personal run view --job \d+: failed to get job log: expired/);
  assert.match(stdout, /failure: tests\/server.test.ts:12 Expected 200, got 500/);
  assert.match(stdout, /Depot CI \/ test \(6\) \(failed\)/);
  assert.match(stdout, new RegExp(`depot ci retry ${runId} --org ${org} --failed --workflow ${workflowId}`));
  assert.ok(calls.some(({ key }) => key === `${base}/check-runs/${checkId}`));
  assert.ok(calls.some(({ key }) => key === depotCommand("run", "show", runId)));
  assert.ok(calls.some(({ key }) => key === checkPath)); // Direct Depot run looked up its GitHub annotations.
  assert.deepEqual(calls.filter(({ argv }) => argv[1] === "diagnose").map(({ key }) => key).sort(),
    [depotCommand("diagnose", "--attempt", attemptId), depotCommand("diagnose", "--run", runId)].sort());
});

test("pr-logs reads attempt details for an ungrouped Depot job absent from run diagnosis", (t) => {
  const responses = fixture();
  const depot = responses.depot;
  const diagnosis = depot[depotCommand("diagnose", "--run", runId)].data;
  diagnosis.representative_attempts = diagnosis.representative_attempts.slice(0, 1);
  depot[depotCommand("steps", attemptId2)].data.steps[0].name = "Verify workspace";
  depot[depotCommand("diagnose", "--attempt", attemptId2)].data.representative_attempts[0].relevant_lines =
    [{ content: "Verify failed after a dependency failed" }];

  const result = run(t, "pr-logs.mjs", [depotRunUrl, "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  const verify = JSON.parse(result.stdout).results[0].jobs.find(({ id }) => id === jobId2);
  assert.equal(verify.name, "verify");
  assert.equal(verify.omitted, undefined);
  assert.deepEqual(verify.failedSteps, ["Verify workspace"]);
  assert.deepEqual(verify.logTail, ["Verify failed after a dependency failed"]);
  assert.deepEqual(result.calls.filter(({ argv }) => argv[1] === "diagnose").map(({ key }) => key),
    [depotCommand("diagnose", "--run", runId), depotCommand("diagnose", "--attempt", attemptId2)]);
});

test("pr-logs calls Depot once for grouped jobs across workflows and reads only the representative steps", (t) => {
  const responses = fixture();
  const otherId = "0workflow2";
  const otherUrl = `https://depot.dev/orgs/${org}/workflows/${otherId}`;
  const shards = Array.from({ length: 12 }, (_, i) => depotJob(`shard${i}`, `attempt${i}`, `test (shard=${i})`));
  const cancelled = {
    ...jobs[1], status: "cancelled", attempts: [{ ...jobs[1].attempts[0], status: "cancelled" }],
  };
  const other = { ...workflow, workflow_id: otherId, jobs: shards };
  const github = responses["gh-work"];
  const shardChecks = shards.map((job, i) => {
    const id = checkId2 + i + 1;
    github[anno(id)] = { data: [] };
    return check(id, job.job_display_name, "depot-checks", 421, `${otherUrl}?job=${job.job_id}`, `${browser}/runs/${id}`);
  });
  github[checkPath].data.check_runs = [
    depotCheck, { ...secondCheck, conclusion: "cancelled" }, ...shardChecks,
  ];
  github[`${base}/actions/runs?head_sha=${sha}&per_page=100`].data.workflow_runs = [];
  responses.depot[depotCommand("workflow", "show", otherId)] = { data: { run: metadata, workflow: other } };
  responses.depot[depotCommand("status", runId)].data.workflows = [
    { ...workflow, jobs: [jobs[0], cancelled] }, other,
  ];
  const diagnosis = responses.depot[depotCommand("diagnose", "--run", runId)].data;
  diagnosis.representative_attempts = diagnosis.representative_attempts.slice(0, 1);
  diagnosis.failure_groups[0].omitted_representative_count = shards.length;

  const grouped = run(t, "pr-logs.mjs", ["221", "--repo", "acme/app", "--json"], responses);
  assert.equal(grouped.status, 0, grouped.stdout);
  const results = JSON.parse(grouped.stdout).results;
  assert.deepEqual(results.map((report) => report.name), [depotCheck.name, ...shardChecks.map((item) => item.name)]);
  assert.deepEqual(results[0].jobs[0].failedSteps, ["Run workspace tests"]);
  assert.deepEqual(results[0].jobs[0].logTail, ["start test", "assertion failed", "exit 1"]);
  assert.ok(results.slice(1).every((report) => report.jobs[0].omitted && !report.jobs[0].logTail.length));
  assert.deepEqual(grouped.calls.filter(({ argv }) => ["diagnose", "steps"].includes(argv[1])).map(({ key }) => key),
    [depotCommand("diagnose", "--run", runId), depotCommand("steps", attemptId)]);

  github[checkPath].data.check_runs = [{ ...secondCheck, conclusion: "cancelled" }];
  const onlyCancelled = run(t, "pr-logs.mjs", ["221", "--repo", "acme/app", "--json"], responses);
  assert.equal(onlyCancelled.status, 0, onlyCancelled.stdout);
  const [report] = JSON.parse(onlyCancelled.stdout).results;
  assert.equal(report.jobs[0].status, "cancelled");
  assert.ok(!onlyCancelled.calls.some(({ argv }) => ["diagnose", "steps"].includes(argv[1])));
});

test("pr-logs falls back to numbered step logs or the job log while a run is in progress", (t) => {
  const responses = fixture();
  const github = responses["gh-work"];
  const jobPath = `${base}/actions/jobs/${actionsJobId}`;
  const { steps } = actionsJob;
  github[ghLogs] = { code: 1, stderr: "log not yet available: workflow run is still in progress" };
  github[jobPath] = { data: { ...actionsJob, steps: [...steps, { ...steps[1], number: 3 }] } };
  github[`${jobPath}/steps/2/logs`] = { text: "first line\nsecond line\n" };
  github[`${jobPath}/steps/3/logs`] = { text: "third line\n" };
  const args = [actionsJobUrl, "--max-lines", "2", "--json"];
  const numbered = run(t, "pr-logs.mjs", args, responses);
  assert.equal(numbered.status, 0, numbered.stdout);
  assert.deepEqual(JSON.parse(numbered.stdout).results[0].jobs[0].logTail, ["second line", "third line"]);
  assert.deepEqual(numbered.calls.filter(({ argv }) => argv[1] === "--allow-escape-sequences").map(({ key }) => key).sort(),
    [`${jobPath}/steps/2/logs`, `${jobPath}/steps/3/logs`]);

  github[jobPath] = { data: { ...actionsJob, steps: [{ ...steps[1], number: null }] } };
  github[`${jobPath}/logs`] = { text: "setup\nfailure\nfinal line\n" };
  const unnumbered = run(t, "pr-logs.mjs", args, responses);
  assert.equal(unnumbered.status, 0, unnumbered.stdout);
  assert.deepEqual(JSON.parse(unnumbered.stdout).results[0].jobs[0].logTail, ["failure", "final line"]);
  assert.deepEqual(unnumbered.calls.filter(({ argv }) => argv[1] === "--allow-escape-sequences").map(({ key }) => key),
    [`${jobPath}/logs`]);
});

test("pr-logs shares the job concurrency bound across two run URLs and preserves report order", (t) => {
  const responses = fixture();
  const github = responses["gh-work"];
  const runIds = [actionsRun.id, actionsRun.id + 1];
  const names = runIds.map((runId, runIndex) => {
    const path = `${base}/actions/runs/${runId}`;
    const jobs = Array.from({ length: 6 }, (_, i) => ({
      ...actionsJob, run_id: runId, id: actionsJobId + runIndex * 6 + i, name: `run ${runIndex} (shard=${i})`,
    }));
    github[path] = { data: { ...actionsRun, id: runId } };
    github[`${path}/jobs?per_page=100`] = { data: { jobs } };
    for (const [i, job] of jobs.entries()) {
      github[anno(job.id)] = { data: [] };
      github[ghLogs.replace(String(actionsJobId), String(job.id))] = { text: job.name, delayMs: 400 - 20 * i };
    }
    return jobs.map(({ name }) => [name, name]);
  });
  const result = run(t, "pr-logs.mjs", [...runIds.map((id) => `${browser}/actions/runs/${id}`), "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).results.map(({ jobs }) => jobs.map(({ name, logTail }) => [name, logTail[0]])), names);
  let active = 0;
  let peak = 0;
  for (const call of result.calls.filter(({ key }) => key.startsWith("run view "))) {
    active += call.finished ? -1 : 1;
    peak = Math.max(active, peak);
  }
  assert.equal(active, 0);
  assert.ok(peak > 1 && peak <= 6, `peak log reads: ${peak}`);
});

test("GitHub CLI text reads classify a missing log as a terminal HTTP 404", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-logs-text-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, "gh");
  writeFileSync(executable, `#!${process.execPath}
if (process.argv[2] === "auth") process.exit(1);
console.error("gh: Not Found (HTTP 404)");
process.exitCode = 1;
`, { mode: 0o755 });
  const client = createGhClient(executable);
  t.after(() => client.close());
  await assert.rejects(client.text(`${base}/actions/jobs/${actionsJobId}/logs`), { status: 404, retryable: false });
});

test("watch-run uses Depot's parent run ID and keeps the native watcher exit codes", (t) => {
  const failed = run(t, "watch-run.mjs", ["--once", `${depotUrl}?job=${jobId}&attempt=${attemptId}`]);
  assert.equal(failed.status, 4, failed.stdout);
  assert.match(failed.stdout, /test \(shard=6\)/);
  assert.doesNotMatch(failed.stdout, /failed: verify/);
  assert.deepEqual(failed.calls.map(({ key }) => key), [
    depotCommand("workflow", "show", workflowId), depotCommand("status", runId),
  ]);

  const responses = fixture();
  const running = { ...depotStatus, status: "running", workflows: [] };
  const finished = { ...depotStatus, status: "finished", workflows: [] };
  responses.depot[depotCommand("status", runId)] = { sequence: [{ data: running }, { data: finished }] };
  const pending = run(t, "watch-run.mjs", ["--once", depotRunUrl], responses);
  assert.equal(pending.status, 8, pending.stdout);
  assert.match(pending.stdout, /^PENDING:/);
  const polled = run(t, "watch-run.mjs", [depotRunUrl, "--interval", "1"], responses, { clock: true });
  assert.equal(polled.status, 0, polled.stdout);
  assert.match(polled.stdout, /^PASSED$/m);
  assert.deepEqual(polled.sleeps, [30_000]);
  assert.equal(polled.calls.filter(({ key }) => key === depotCommand("run", "show", runId)).length, 1);
});

test("watch-run matches Workflow / Job targets on a Depot run URL", (t) => {
  const responses = fixture();
  const key = depotCommand("status", runId);
  const finished = { ...workflow, status: "finished", jobs: [{ ...jobs[0], status: "finished" }] };
  const args = ["--once", depotRunUrl, "--until-job", "Depot CI / test (shard=6)"];
  responses.depot[key] = { data: { ...depotStatus, status: "finished", workflows: [finished] } };
  const passed = run(t, "watch-run.mjs", args, responses);
  assert.equal(passed.status, 0, passed.stdout);
  assert.match(passed.stdout, /^PASSED\n/);
  assert.match(passed.stdout, /^workflow: Depot CI \(completed\/success\)$/m);

  const downstream = { workflow_id: "0deploy000", name: "Deploy", status: "running",
    jobs: [{ ...jobs[0], job_id: "0deployjob", status: "waiting" }] };
  responses.depot[key] = { data: { ...depotStatus, status: "running", workflows: [finished, downstream] } };
  const settled = run(t, "watch-run.mjs", args, responses);
  assert.equal(settled.status, 0, settled.stdout);
  assert.match(settled.stdout, /^SETTLED: 1 target job passed/);
});

test("watch-run uses the global Depot timeout until the run identifies a repository", (t) => {
  const responses = fixture();
  responses.depot[depotCommand("status", runId)] = { data: { ...depotStatus, status: "running", workflows: [] } };
  const settings = { "*": { timeoutSeconds: 110 }, "acme/app": { timeoutSeconds: 47 } };
  const scoped = run(t, "watch-run.mjs", [depotRunUrl], responses, { clock: true, settings });
  assert.equal(scoped.status, 8, scoped.stdout);
  assert.match(scoped.stdout, /^TIMEOUT: timed out after 47 s/m);
  delete responses.depot[depotCommand("run", "show", runId)].data.repo;
  const global = run(t, "watch-run.mjs", [depotRunUrl], responses, { clock: true, settings });
  assert.equal(global.status, 8, global.stdout);
  assert.match(global.stdout, /^TIMEOUT: timed out after 110 s/m);
});
