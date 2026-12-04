#!/usr/bin/env node
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { DepotError, depotJson, depotStatus, parseDepotUrl, resolveDepotRun, selectDepotTarget } from "./depot.mjs";
import { QueryError, createGhClient, formatRateLimit, readTogether } from "./gh-client.mjs";
import { createGitHub } from "./github.mjs";
import { ConfigError, configPath, loadConfig, parsePrTarget, resolveGitHubCli, settingsFor } from "./repo-config.mjs";
import { BLOCK_LINES, EXIT } from "./verdict.mjs";

const USAGE = `Usage: pr-logs.mjs <PR URL|number> [--repo OWNER/NAME] [--max-lines N] [--json]
       pr-logs.mjs <GitHub Actions, GitHub check, or Depot CI URL> ... [--max-lines N] [--json]

Reads failed checks on a PR's current head or inspects the supplied URLs. Prints
failed jobs, steps, annotations, and rerun commands without rerunning anything.
--max-lines limits the error log tail per job (default ${BLOCK_LINES}).

Exit: 0 inspection complete, 7 a request failed, 64 usage or configuration error.
`;

class UsageError extends Error {}

const CONCURRENCY = 6;
const mapConcurrent = (items, concurrency, fn) => Readable.from(items).map(fn, { concurrency }).toArray();

function parseUrl(value) {
  const depot = parseDepotUrl(value);
  if (depot) return { provider: "depot", ...depot };
  const url = URL.parse(value);
  if (!url) return null;
  if (url.origin === "https://api.github.com") {
    const match = /^\/repos\/([\w.-]+)\/([\w.-]+)\/check-runs\/(\d+)\/?$/.exec(url.pathname);
    if (!match) return null;
    const [, owner, repo, checkId] = match;
    return { provider: "check", owner, repo, checkId, url: url.href };
  }
  if (url.origin !== "https://github.com") return null;
  const actions = /^\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(?:\/job\/(\d+))?\/?$/.exec(url.pathname);
  if (actions) {
    const [, owner, repo, runId, attempt, jobId] = actions;
    return { provider: "github", owner, repo, runId, attempt, jobId, url: url.href };
  }
  const check = /^\/([\w.-]+)\/([\w.-]+)\/(?:runs\/(\d+)|pull\/\d+\/checks)\/?$/.exec(url.pathname);
  const checkId = check?.[3] ?? url.searchParams.get("check_run_id");
  return check && /^\d+$/.test(checkId ?? "")
    ? { provider: "check", owner: check[1], repo: check[2], checkId, url: url.href } : null;
}

async function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      repo: { type: "string" },
      "max-lines": { type: "string", default: String(BLOCK_LINES) },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    } });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  if (values.help) return null;
  const maxLines = Number(values["max-lines"]);
  if (!/^\d+$/.test(values["max-lines"]) || !Number.isSafeInteger(maxLines) || maxLines < 1) {
    throw new UsageError("--max-lines must be a positive integer");
  }
  if (!positionals.length) throw new UsageError("name a pull request or a check, run, or job URL");
  const [first] = positionals;
  if (/^(?:#?\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?(?:[?#].*)?)$/.test(first)) {
    if (positionals.length !== 1) throw new UsageError("name one pull request or one or more CI URLs");
    const { pr, error } = await parsePrTarget(first, { repo: values.repo });
    if (error) throw new UsageError(error);
    return { pr, maxLines, json: values.json };
  }
  const targets = positionals.map((value) => {
    const target = parseUrl(value);
    if (!target) throw new UsageError(`unrecognized CI URL: ${value}`);
    return target;
  });
  return { targets, maxLines, json: values.json };
}

const repoPath = ({ owner, repo }) => `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
const githubFailed = ({ status, conclusion }) => status === "completed" &&
  conclusion && !["success", "neutral", "skipped"].includes(conclusion);
const depotFailed = (status) => status === "failed" || status === "cancelled";
const hasOmittedDuplicates = (diagnosis) => diagnosis?.bounds?.omitted_failure_group_count > 0 ||
  diagnosis?.bounds?.omitted_attempt_count > 0 ||
  (diagnosis?.failure_groups ?? []).some((group) => group.omitted_representative_count > 0);
const tail = (text, count) => text.trimEnd().split(/\r?\n/).filter(Boolean).slice(-count);

function targetForCheck(repo, check) {
  for (const url of [check.detailsUrl, check.link]) {
    const target = parseUrl(url);
    if (target?.provider === "depot") return { ...target, check, checkRepo: repo };
    if (target?.provider === "github" && repoPath(target).toLowerCase() === repoPath(repo).toLowerCase()) {
      return { ...target, check, checkRepo: repo };
    }
  }
  return { url: check.link, provider: "unsupported", check, checkRepo: repo };
}

function isReadFailure(error) {
  return error instanceof QueryError || error instanceof DepotError;
}

async function collect(errors, read, fallback) {
  try {
    return await read();
  } catch (error) {
    if (!isReadFailure(error)) throw error;
    errors.push(error.rateLimit ? formatRateLimit(error.rateLimit) : error.message);
    return fallback;
  }
}

async function annotations(client, repo, checkId) {
  return (await client.rest(`${repoPath(repo)}/check-runs/${checkId}/annotations?per_page=100`)).flat();
}

async function inspectActions(client, target, report, maxLines) {
  const repo = `${target.owner}/${target.repo}`;
  const base = `${repoPath(target)}/actions`;
  const runPath = `${base}/runs/${target.runId}`;
  const snapshotPath = target.attempt ? `${runPath}/attempts/${target.attempt}` : runPath;
  let jobs, run;
  if (target.jobId) {
    const job = await client.rest(`${base}/jobs/${target.jobId}`, { paginate: false });
    if (String(job.run_id) !== target.runId) throw new QueryError(`job ${target.jobId} does not belong to run ${target.runId}`);
    jobs = [job];
    report.status = job.conclusion || job.status;
  } else {
    const [metadata, pages] = await readTogether([
      client.rest(snapshotPath, { paginate: false }),
      client.rest(`${snapshotPath}/jobs?per_page=100`),
    ]);
    run = metadata;
    jobs = pages.flatMap((page) => page.jobs);
    report.status = run.conclusion || run.status;
    report.name ??= run.name;
  }
  report.runId = target.runId;
  const failed = jobs.filter(githubFailed);
  if (failed.length || (run && githubFailed(run))) {
    report.rerunCommands.push([client.executable, "run", "rerun", target.runId, "--failed", "--repo", repo]);
  }
  report.jobs = await mapConcurrent(failed, CONCURRENCY, async (job) => {
    const failedSteps = (job.steps ?? []).filter(githubFailed);
    const detail = { id: String(job.id), name: job.name, status: job.conclusion, url: job.html_url,
      failedSteps: failedSteps.map((step) => step.name) };
    detail.annotations = target.check?.id === job.id ? [] : await collect(report.errors,
      () => annotations(client, target, job.id), []);
    detail.logTail = await collect(report.errors, async () => {
      const { code, stdout, stderr } = await client.run(["run", "view", "--repo", repo, "--job", String(job.id), "--log-failed"]);
      if (code === 0) return tail(stdout, maxLines);
      if (/still in progress/i.test(stderr)) {
        const jobPath = `${base}/jobs/${job.id}`;
        const numberedSteps = failedSteps.filter((step) => step.number != null);
        const paths = numberedSteps.length ? numberedSteps.map((step) => `${jobPath}/steps/${step.number}/logs`) : [`${jobPath}/logs`];
        const logs = [];
        for (const path of paths) logs.push(await collect(report.errors, () => client.text(path), ""));
        return tail(logs.join("\n"), maxLines);
      }
      throw new QueryError(`${client.executable} run view --job ${job.id}: ${stderr.trim().split(/\r?\n/, 1)[0] || `exit ${code}`}`);
    }, []);
    return detail;
  });
}

const depotRunKey = (target, run) => `${target.org}/${run.run_id}`;

function getDepotRun(target, runs) {
  const key = `${target.org}/${target.id}`;
  if (!runs.has(key)) runs.set(key, resolveDepotRun(target));
  return runs.get(key);
}

async function inspectDepot(target, report, { maxLines, clientFor, runs, statuses, checks, diagnoses, failedJobsByRun }) {
  const { run, workflowId } = await getDepotRun(target, runs);
  report.runId = run.run_id;
  const statusKey = depotRunKey(target, run);
  if (!statuses.has(statusKey)) statuses.set(statusKey, depotStatus(target.org, run.run_id));
  const snapshot = await statuses.get(statusKey);
  const { workflows, status, attempt } = selectDepotTarget(snapshot, { ...target, workflowId });
  report.status = status;
  const [owner, repo] = (run.repo || "").split("/");
  const repoTarget = { owner, repo };
  const sha = run.head_sha || run.sha;
  const retry = ["depot", "ci", "retry", run.run_id, "--org", target.org];
  const diagnoseRun = !target.jobId || failedJobsByRun.get(statusKey)?.size > 1;
  const failedJobs = [];
  for (const workflow of workflows) {
    const failures = workflow.jobs.filter((job) => depotFailed(attempt?.status ?? job.status));
    failedJobs.push(...failures.map((job) => ({ workflow, job })));
    if (workflow.error_message) report.workflowErrors.push({ name: workflow.name, message: workflow.error_message });
    if (target.jobId) {
      for (const job of failures) {
        if (depotFailed(job.status)) report.rerunCommands.push([...retry, "--job", job.job_id]);
      }
    } else if (failures.length) {
      report.rerunCommands.push([...retry, "--failed", "--workflow", workflow.workflow_id]);
    }
  }
  report.jobs = await mapConcurrent(failedJobs, CONCURRENCY, async ({ workflow, job }) => {
    const jobAttempt = attempt ?? job.attempts.reduce((latest, item) =>
      !latest || item.attempt > latest.attempt ? item : latest, null);
    const detail = { id: job.job_id, name: job.job_display_name, status: attempt?.status ?? job.status,
      url: jobAttempt?.view_url, failedSteps: [], logTail: [], annotations: [] };
    if (!target.check && owner && repo && sha) {
      detail.annotations = await collect(report.errors, async () => {
        const client = clientFor(repoTarget);
        const key = `${run.repo}@${sha}`;
        if (!checks.has(key)) checks.set(key, createGitHub(client).commitCheckRuns(repoTarget, sha));
        const match = (await checks.get(key)).find((check) => {
          const link = parseDepotUrl(check.details_url);
          return link?.org === target.org && link.id === workflow.workflow_id && link.jobId === job.job_id;
        });
        return match ? annotations(client, repoTarget, match.id) : [];
      }, []);
    }
    if (!jobAttempt || jobAttempt.status === "cancelled") return detail;
    const { attempt_id: attemptId } = jobAttempt;
    let failure;
    if (diagnoseRun) {
      if (!diagnoses.has(statusKey)) diagnoses.set(statusKey, depotJson(target.org, ["diagnose", "--run", run.run_id]));
      const runDiagnosis = await collect(report.errors, () => diagnoses.get(statusKey), null);
      failure = runDiagnosis?.representative_attempts?.find((item) => item.attempt_id === attemptId);
      if (!failure && hasOmittedDuplicates(runDiagnosis)) {
        detail.omitted = "Omitted by Depot run diagnosis after representative failures.";
        return detail;
      }
    }
    if (!failure) {
      const attemptDiag = await collect(report.errors, () => depotJson(target.org, ["diagnose", "--attempt", attemptId]), null);
      failure = attemptDiag?.representative_attempts?.find((item) => item.attempt_id === attemptId);
    }
    const steps = await collect(report.errors, () => depotJson(target.org, ["steps", attemptId]), null);
    detail.failedSteps = (steps?.steps ?? []).filter(githubFailed).map((step) => step.name);
    // Depot bounds and selects the log lines around the failing step on the server.
    const lines = failure?.relevant_lines?.map((line) => line.content).join("\n");
    detail.logTail = tail(lines || failure?.error_message || "", maxLines);
    return detail;
  });
}

async function inspect(target, context) {
  const report = { provider: target.provider, url: target.check?.link || target.url, jobs: [], annotations: [],
    workflowErrors: [], rerunCommands: [], errors: [] };
  await collect(report.errors, async () => {
    if (target.provider === "check") {
      const client = context.clientFor(target);
      const raw = await client.rest(`${repoPath(target)}/check-runs/${target.checkId}`, { paginate: false });
      const check = { id: raw.id, name: raw.name, detail: raw.conclusion || raw.status,
        link: raw.html_url, detailsUrl: raw.details_url };
      target = targetForCheck(target, check);
      report.provider = target.provider;
    }
    if (target.check) {
      report.name = target.check.name;
      report.status = target.check.detail;
      if (target.check.id != null) {
        report.annotations = await collect(report.errors,
          () => annotations(context.clientFor(target.checkRepo), target.checkRepo, target.check.id), []);
      }
    }
    if (target.provider === "github") await inspectActions(context.clientFor(target), target, report, context.maxLines);
    else if (target.provider === "depot") await inspectDepot(target, report, context);
  });
  return report;
}

const shellWord = (value) => /^[\w./=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
function render({ pr, head, results }) {
  if (pr) console.log(`PR: ${pr}\nHead: ${head}`);
  if (!results.length) console.log("No failed checks on this head.");
  const printAnnotations = (entries) => {
    for (const note of entries) console.log(`  ${note.annotation_level}: ${note.path}:${note.start_line} ${note.message}`);
  };
  for (const report of results) {
    console.log(`\n${report.name || report.url || "Check"}${report.status ? ` (${report.status})` : ""}`);
    if (report.url && report.name) console.log(`  Check: ${report.url}`);
    if (report.runId) console.log(`  Run: ${report.runId}`);
    if (report.provider === "unsupported") console.log("  This check does not link to GitHub Actions or Depot CI logs.");
    printAnnotations(report.annotations);
    for (const { name, message } of report.workflowErrors) console.log(`  ${name}: ${message}`);
    for (const job of report.jobs) {
      console.log(`  Job: ${job.name} (${job.status})`);
      if (job.omitted) console.log(`    ${job.omitted}`);
      for (const step of job.failedSteps) console.log(`    Failed step: ${step}`);
      printAnnotations(job.annotations);
      for (const line of job.logTail) console.log(`    ${line}`);
    }
    for (const argv of report.rerunCommands) console.log(`  Rerun: ${argv.map(shellWord).join(" ")}`);
    for (const error of report.errors) console.log(`  Read failed: ${error}`);
  }
}

async function main(argv, env) {
  const options = await parse(argv);
  if (!options) {
    process.stdout.write(USAGE);
    return 0;
  }
  const settingsPath = configPath(env);
  const config = loadConfig(settingsPath);
  const clients = new Map();
  function clientFor({ owner, repo }) {
    const { executable } = resolveGitHubCli(settingsFor(config, owner, repo), { env, settingsPath });
    if (!clients.has(executable)) clients.set(executable, createGhClient(executable, { env }));
    return clients.get(executable);
  }
  try {
    const context = { maxLines: options.maxLines, clientFor, runs: new Map(), statuses: new Map(), checks: new Map(),
      diagnoses: new Map(), failedJobsByRun: new Map() };
    let targets = options.targets;
    const payload = { results: [] };
    if (options.pr) {
      const pr = options.pr;
      const github = createGitHub(clientFor(pr));
      payload.pr = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;
      payload.head = await github.head(pr);
      const { checks } = await github.commitChecks(pr, payload.head);
      const failedChecks = checks.filter((check) => check.state === "failed");
      const hasFailure = failedChecks.some((check) => check.detail !== "cancelled");
      targets = failedChecks.filter((check) => !hasFailure || check.detail !== "cancelled").map((check) => targetForCheck(pr, check));
      const depotJobs = targets.filter((target) => target.provider === "depot" && target.jobId && target.check.detail !== "cancelled");
      // Distinct workflow dashboard URLs can point at jobs in the same run.
      await mapConcurrent(depotJobs, CONCURRENCY, async (target) => {
        const resolved = await collect([], () => getDepotRun(target, context.runs), null);
        if (!resolved) return; // The target report will show the failed read.
        const key = depotRunKey(target, resolved.run);
        if (!context.failedJobsByRun.has(key)) context.failedJobsByRun.set(key, new Set());
        context.failedJobsByRun.get(key).add(target.jobId);
      });
    }
    payload.results = await mapConcurrent(targets, targets.every((target) => Boolean(target.jobId)) ? CONCURRENCY : 1,
      (target) => inspect(target, context));
    if (options.json) console.log(JSON.stringify(payload, null, 2));
    else render(payload);
    return payload.results.some((result) => result.errors.length > 0) ? EXIT.queryFailed : 0;
  } finally {
    for (const client of clients.values()) client.close();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2), process.env);
} catch (error) {
  if (!(isReadFailure(error) || error instanceof ConfigError || error instanceof UsageError)) throw error;
  const message = error.rateLimit ? formatRateLimit(error.rateLimit) : error.message;
  process.stderr.write(`pr-logs: ${message}\n${error instanceof UsageError ? USAGE : ""}`);
  process.exitCode = isReadFailure(error) ? EXIT.queryFailed : EXIT.usage;
}
