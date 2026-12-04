import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export class DepotError extends Error {}
const DEPOT_TIMEOUT_MS = 60_000;
const DEPOT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** Depot emits both workflow IDs and run IDs under the /workflows/ dashboard path. */
export function parseDepotUrl(value) {
  const url = URL.parse(value);
  if (url?.origin !== "https://depot.dev") return null;
  const match = /^\/orgs\/([\w-]+)\/workflows\/([\w-]+)\/?$/.exec(url.pathname);
  if (!match) return null;
  const [, org, id] = match;
  const jobId = url.searchParams.get("job");
  const attemptId = url.searchParams.get("attempt");
  if ((jobId !== null && !/^[\w-]+$/.test(jobId)) ||
      (attemptId !== null && (!jobId || !/^[\w-]+$/.test(attemptId)))) return null;
  return { url: url.href, org, id, jobId, attemptId };
}

export async function depotJson(org, args, { timeoutMs = DEPOT_TIMEOUT_MS, maxBuffer = DEPOT_MAX_BUFFER_BYTES } = {}) {
  const argv = ["ci", ...args, "--org", org, "--output", "json"];
  let stdout;
  try {
    ({ stdout } = await exec("depot", argv, { timeout: timeoutMs, maxBuffer }));
  } catch (error) {
    const detail = error.killed || error.signal === "SIGTERM" || error.code === "ETIMEDOUT"
      ? `timed out after ${timeoutMs} ms` : error.stderr?.trim() || error.message;
    throw new DepotError(`depot ci ${args.join(" ")}: ${detail.split(/\r?\n/, 1)[0]}`, { cause: error });
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new DepotError(`depot ci ${args.join(" ")} did not return valid JSON`);
  }
}

export async function resolveDepotRun({ org, id }) {
  let result;
  try {
    result = await depotJson(org, ["workflow", "show", id]);
  } catch (error) {
    // `depot ci dispatch` prints /workflows/<run-id>, not /workflows/<workflow-id>.
    if (!error.cause?.stderr?.includes("not_found: Workflow not found")) throw error;
    const run = await depotJson(org, ["run", "show", id]);
    if (run?.run_id !== id) throw new DepotError(`Depot returned no run for ${id}`);
    return { run, workflowId: null };
  }
  if (!result?.run?.run_id || result.workflow?.workflow_id !== id) {
    throw new DepotError(`Depot returned no parent run for workflow ${id}`);
  }
  return { run: result.run, workflowId: id };
}

export async function depotStatus(org, runId) {
  const status = await depotJson(org, ["status", runId]);
  if (status?.run_id !== runId || typeof status.status !== "string" || !Array.isArray(status.workflows)) {
    throw new DepotError(`Depot returned no status for run ${runId}`);
  }
  return status;
}

/** Select the part named by a dashboard URL. An attempt belongs to its job, not the whole run. */
export function selectDepotTarget(status, { workflowId, jobId, attemptId }) {
  let workflows = status.workflows;
  if (workflowId) {
    workflows = workflows.filter((workflow) => workflow.workflow_id === workflowId);
    if (!workflows.length) throw new DepotError(`Depot run ${status.run_id} does not contain workflow ${workflowId}`);
  }
  if (!jobId) return { workflows, status: workflowId ? workflows[0].status : status.status };
  for (const workflow of workflows) {
    const job = workflow.jobs.find((entry) => entry.job_id === jobId);
    if (!job) continue;
    const attempt = attemptId ? job.attempts.find((entry) => entry.attempt_id === attemptId) : null;
    if (attemptId && !attempt) throw new DepotError(`Depot job ${jobId} does not contain attempt ${attemptId}`);
    return { workflows: [{ ...workflow, jobs: [job] }], status: attempt?.status ?? job.status, attempt };
  }
  throw new DepotError(`Depot run ${status.run_id} does not contain job ${jobId}`);
}
