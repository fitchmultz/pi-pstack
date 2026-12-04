// Replays GitHub REST/GraphQL and Depot CLI snapshots at the process boundary.
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const argv = process.argv.slice(2);
const cli = basename(process.argv[1]);
if (argv[0] === "auth") process.exit(1); // Keep the offline GitHub client on the CLI path.
if (cli !== "depot" && ("GH_TOKEN" in process.env || "GITHUB_TOKEN" in process.env)) {
  throw new Error("Unexpected ambient GitHub credentials");
}
const log = process.env.PR_LOGS_FIXTURE_LOG;
const key = cli === "depot" ? argv.join(" ") : argv[0] === "api"
  ? argv[argv[1] === "--allow-escape-sequences" ? 2 : 1] : argv.join(" ");
const call = { cli, key, argv };
const fixture = JSON.parse(readFileSync(process.env.PR_LOGS_FIXTURE, "utf8"));
const prior = readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse)
  .filter((entry) => entry.cli === cli && entry.key === key && !entry.finished).length;
appendFileSync(log, `${JSON.stringify(call)}\n`);
const response = fixture[cli]?.[key];
if (!response) throw new Error(`Unexpected ${cli} invocation: ${key}`);
const outcome = response.sequence?.[prior] ?? response;
if (outcome.delayMs) {
  await delay(outcome.delayMs);
  appendFileSync(log, `${JSON.stringify({ ...call, finished: true })}\n`);
}
if (outcome.stderr) console.error(outcome.stderr);
if (outcome.code) process.exit(outcome.code);
if (argv.includes("--include")) {
  for (const page of outcome.pages ?? [outcome.data]) {
    process.stdout.write(`HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(page)}\n`);
  }
} else {
  process.stdout.write(outcome.text ?? JSON.stringify(outcome.data));
}
