---
name: watch-pr
description: "Wait for PR checks, reviews, or merge readiness; list, reply to, or resolve review threads (pr-threads); watch runs (watch-run); inspect failed CI (pr-logs)."
---

# Watch a pull request

Read [the Pi execution contract](../../docs/harness/pi.md).

Use the watcher to wait until one GitHub pull request can be merged, or to learn what blocks it. It checks four things on the head commit: the checks finished, the required reviewers signed off, the review threads are resolved, and GitHub can merge. Do not write your own check loop. Do not add separate reads after `gh pr checks --watch`.

The watcher (`scripts/watch-pr.mjs`) only reads from GitHub. It does not merge, comment, rerun, or resolve. Use `scripts/pr-threads.mjs` to list, reply to, or resolve review threads. Use `scripts/watch-run.mjs` to wait on a GitHub Actions or Depot CI run, and `scripts/pr-logs.mjs` to inspect failed checks.

## Start the watcher

Start `scripts/watch-pr.mjs` from this skill's directory with `background_command`. Then do other work or end the turn. Do not poll the job.

```json
{"action":"start","command":"node SKILL_DIRECTORY/scripts/watch-pr.mjs https://github.com/OWNER/REPO/pull/123"}
```

- Name the pull request by URL, or by number with `--repo OWNER/NAME`. A number without `--repo` refers to the `origin` remote of the current directory.
- `--timeout SECONDS` ends the watch after that time. It overrides the configured `timeoutSeconds`. If neither is set, the watch ends after 3600 seconds. `0` waits without limit.
- `--interval SECONDS` is the time between ordinary polls. The default is 60 and the minimum is 30 (lower positive values are clamped to 30 without error to protect GitHub API rate limits).
- `--once` prints the verdict for the current state and exits. Pass multiple PR numbers or URLs to print one summary line per PR in input order. The exit code is the highest verdict code, or `0` when each PR is `READY` or `MERGED`. Background polling still accepts one PR only.
- `--once --json` prints one verdict object, or an array for multiple PRs. It includes the verdict and exit code, head commit, checks, expected checks, reviewers, threads, PR comments, and merge state when available.
- `--sha SHA`, full or short, evaluates nothing until GitHub reports that commit as the head. Pass `--sha $(git rev-parse HEAD)` right after `git push`: GitHub can answer the first read with the previous head, and without `--sha` the watcher would judge that older commit's checks and threads. If a later poll observes GitHub move from that initial pre-push head to a different commit `C` (`C !== sha`, such as an amended or newer push), the watcher logs the move and follows `C` instead of hanging until `--timeout`. The wait shares the watch's `--timeout` and `--interval`; `--once` reports `waiting for: the head to reach <sha>` without waiting whenever the current head does not match `--sha`.
- `--required-checks-only` treats non-required, non-reviewer checks as optional when `pending` (including `waiting`, `queued`, `in_progress`) or `cancelled`, so manual-approval or non-blocking jobs do not block readiness once required checks and reviewers are green. Explicit failures (`failure`, `timed_out`, `action_required`, etc.) still block with exit 4. Required status checks from branch protection/rulesets and configured reviewer checks are never ignored. Fail-closed: if branch protection and rulesets declare no required status checks for the base branch, the watcher reports `UNKNOWN` (exit 9).
- Without `background_command`, run the watcher with `bash` and a `--timeout` below the `bash` time limit.
- Start one job for each pull request.
- **Sequencing rule:** never start `scripts/watch-pr.mjs` in the same parallel tool batch as `scripts/pr-threads.mjs` replies/resolutions or `gh pr comment` / review mutations. Always await the thread/comment mutation first, then start the watcher so its first poll cannot race ahead of the resolution and exit `3` on threads you were in the middle of resolving.
- While a watch is waiting, it logs each distinct waiting line immediately and emits a periodic heartbeat every 300 seconds (`(N s elapsed)`) when the waiting text is unchanged, so `output.log` distinguishes an active wait from a stalled process.

For `github.com` reads, the watchers resolve the configured GitHub CLI's token once via `<cli> auth token --hostname github.com` (with ambient `GH_TOKEN`/`GITHUB_TOKEN` stripped) and use keep-alive `node:https`. Plain `gh` handles REST reads through `gh api` so a wrapper can choose the account for the repository. To use direct HTTPS for REST, configure an account-specific CLI such as `gh-work` or `gh-personal`. For GraphQL, configure the CLI for the account that can read the repository. Custom `GH_HOST` enterprise hosts, wrappers where token lookup fails, and all `pr-threads.mjs` mutations stay on the configured GitHub CLI. On a read's first HTTP `401` (or CLI exit 4), the watcher re-resolves the same configured account token once (discarding cached ETag responses if the token changed) and retries once before failing with auth diagnostics; mutations are never replayed. GitHub and Depot CLI calls share the 30-second request timeout (neither CLI sets an HTTP client response timeout).

After a rate-limited read, the watcher uses a future reset or `Retry-After` instead of the ordinary polling interval. If that time has already passed, the watcher uses the ordinary interval to avoid retrying in a tight loop. Secondary limits without a deadline start with a wait of at least 60 seconds. Repeated secondary limits back off separately. These waits use no ordinary query retries and do not extend `--timeout`. With `--once`, the watcher reports the rate limit without waiting. Repeated single-page REST reads send `If-None-Match` with the previous response's ETag so unchanged GitHub responses return `304 Not Modified` without spending hourly REST quota.

## Read the verdict

The verdict is the last output. It has at most 20 lines and 2048 bytes, so a completion notice shows all of it. Earlier lines are progress.

```text
BLOCKED: 1 unresolved review thread
pr: https://github.com/OWNER/REPO/pull/123
commit: 6e9e0011bc4e754c032e6afcf47f5b15ffcc96ed (head did not move during this watch)
checks on 6e9e001: 4 passed, 0 failed, 0 pending, 2 skipped
expected checks: all present (1 workflow that every push starts, 1 required check)
reviewers:
  Greptile: 5/5 on 6e9e001
  Review bot: passed on 6e9e001
unresolved review threads: 1
  app/lib/dedup.ts:208 @reviewer [6e9e001 head, blocks]: Use the existing indexed predicate ...
merge: MERGEABLE; GitHub merge state CLEAN; review decision none
```

| Exit | First line | Meaning |
| --- | --- | --- |
| 0 | `READY` or `MERGED` | Every rule passed on the named commit, or the pull request is merged. |
| 2 | `BLOCKED: merge conflicts ...` | Resolve the conflicts. |
| 3 | `BLOCKED: N unresolved review threads`, `BLOCKED: N resolved review threads with new replies`, or `BLOCKED: N unaddressed PR comments` | Fix or rebut each inline thread or PR conversation comment. Resolve open inline threads (`pr-threads.mjs --resolve PRRT_...`); for a resolved thread re-surfaced by a newer reply (`[resolved, new reply]`), post a PR-author reply (`pr-threads.mjs --reply PRRT_... --body-file ...`) to clear it automatically. Minimize attributed review flags (`pr-threads.mjs --resolve IC_...`), or for human reviewer and severity-tagged bot comments either minimize (`IC_...`) or post a PR-author reply that links the comment (`#issuecomment-<id>` / URL) or uniquely quotes it (`> ...`). |
| 4 | `BLOCKED: N checks failed` | The block links each failed check. |
| 5 | `BLOCKED: timed out ...` or `BLOCKED: not ready ...` | The watch ran out of time or the pull request is not ready. The line says what the watcher was waiting for, including a GitHub rate limit. |
| 6 | `BLOCKED: ...` | Draft, closed, changes requested, behind the base branch, or GitHub requires an approving review. |
| 7 | `BLOCKED: GitHub query failed ...` | The watcher could not read GitHub. The block names the GitHub CLI it ran. |
| 8 | `BLOCKED: NAME did not sign off ...` | A required reviewer reported on this commit and did not pass. When a check-based reviewer fails or finishes skipped/neutral, its `reviewers:` line includes the check run link so you can inspect the Check Run summary even when no inline thread is open. |
| 9 | `UNKNOWN: ...` | The watcher cannot prove readiness — including when a configured reviewer reaches its per-head `timeoutSeconds` cap after other checks and reviewers have settled. |
| 64 | none | Wrong arguments or an invalid configuration file. The message is on stderr. |

- The notice of a succeeded job has no output. Exit 0 always means `READY` or `MERGED`. To see the commit, read the block with `{"action":"status","id":"JOB_ID"}`.
- `READY` is true only for the commit in the block. The watcher follows new pushes while it runs.
- `UNKNOWN` is not `READY`. Verify the named item yourself and report what you verified.
- **Stalled text-based reviewer (e.g. Greptile) handling:** when the watcher exits `9` with `UNKNOWN: Greptile: no review on <sha> after 600 s ...` while CI and other required reviewers are green, check whether Greptile is running or stalled across recent repository PRs, try at most one retrigger (`@greptileai`) on that head commit if none was tried yet, and if Greptile still does not start (webhook or service outage), immediately ask the user whether to merge without Greptile instead of waiting silently.
- After you fix a blocker, start the watcher again.
- The watcher does not know the user's merge permission or hold. `READY` does not authorize a merge.

## How the watcher decides

- **Checks.** It reads the check runs, commit statuses and workflow runs of the head commit. It does not read the pull request's check list, which omits runs that `workflow_dispatch` started. A workflow run that is not finished, or did not succeed, counts as a check even while it has no job. For a private repository on GitHub Free, the watcher uses classic branch protection when the rulesets endpoint says it requires GitHub Pro or a public repository.
- **Optional checks.** Named checks listed in `optionalChecks` in `watch-pr.json` (even on stacked branches without branch-protection rules) and non-required checks under `--required-checks-only` settle without blocking when `pending` or `cancelled`, and appear in the verdict summary as `optional (ignored)`. Explicit failures (`failure`, `timed_out`, etc.) still block with exit 4. Required status checks declared by branch protection/rulesets and configured reviewer checks (including `${check} (${baseRef})` stacked-PR names) are never ignored. If GitHub declares no required status checks for the base branch, `--required-checks-only` fails closed with `UNKNOWN` (exit 9).
- **Checks that have not started.** A commit with no failed and no pending check is not ready while an expected check is absent. Expected checks are the status checks that the base branch requires (which wait until the overall timeout unless a configured reviewer rule caps the wait) and each workflow that every push to the pull request starts (which also waits until the overall timeout so GitHub Actions event-queue delays do not turn valid PRs into `UNKNOWN`). A workflow with a path or branch filter and no run is unknown unless another run of the same event exists on the commit. A commit with no checks and no expected check is unknown.
- **Reviewers.** Only configured rules count. Check-based reviewers match `check` or `${check} (<baseRef>)`. An old-base cancellation is ignored only if the old check is not protected and a newer current-base check matches the same reviewer rule. Both checks must come from the same GitHub App outside Actions, or from the same workflow in distinct check suites. Other failures still block. Greptile’s excluded-author notice counts as `skipped (excluded author)`. A newer unscored Greptile status means the review is still in progress.
- **Merge queue.** When a pull request is queued in GitHub's merge queue (`mergeQueueEntry`), the watcher stays active (`waiting on <sha>: merge queue (#<pos>, <state> on <queueSha>)`) until the pull request merges (`MERGED`, exit `0`), the queue commit becomes `UNMERGEABLE` (exit `4`, listing failed checks on the queue commit), or GitHub ejects that commit from the merge queue before merging (exit `4` if queue-commit checks failed, else exit `6`).
- **Threads, PR comments, and merge state.** Every unresolved inline review thread blocks, and so does any **resolved** inline thread whose newest reply is from a non-author human reviewer or from a bot carrying a structured severity tag (such as `blocks · high` or a Greptile `P0`–`P3` badge), marked `[resolved, new reply]` with the latest reply's author, commit/timestamp context, severity, and snippet instead of the stale root comment. Polite bot confirmations without a severity tag do not re-surface resolved threads, and a later PR-author reply on that thread makes the newest comment the PR author's and clears the re-surfaced status automatically. The GraphQL query fetches both the root comment and the newest 20 replies (`rootComment` + `comments(last: 20)`) so long threads (>20 comments) preserve root metadata and always inspect the latest reply. The watcher also reads PR conversation comments in the same GraphQL query (paginating automatically when a PR has >100 comments) and blocks on unaddressed attributed review flags (such as Grok Bot `— Attributed to ...` / leading `Review flag` comments, even when posted under the PR author's login) until minimized as resolved (e.g. `pr-threads.mjs --resolve IC_...`), plus human reviewer comments from someone other than the PR author and bot comments carrying a structured severity tag until minimized or explicitly referenced (linked via `#issuecomment-<id>` / URL or quoted with `> ...`) by a later non-flag PR-author reply. Comments already consumed by a configured text reviewer rule (such as Greptile verdicts), automated bot linkback/summary comments (`<!-- linear-linkback -->`, `<!-- tars-review`, `<!-- pi-tars`), Greptile bot comments that start with `<!-- greptile-status -->`, and informational deploy bots (GraphQL `Bot` accounts without a severity tag) do not block. Each thread includes its short commit SHA (`head` vs `older`), author, `path:line`, parsed severity tag (`blocks`, `fix-if-cheap`, `next-action`, `critical`, `high`, `medium`, `low`, `nit`, `p0`–`p3`) when present, and concise snippet. Conflicts, a draft, requested changes and a head behind its base block.

## Manage review threads and PR comments (`pr-threads.mjs`)

Use `scripts/pr-threads.mjs` to inspect unresolved inline review threads (`PRRT_...`), resolved threads with newer non-author replies (`[resolved, new reply]`), and unaddressed PR conversation comments (`IC_...`) with their GraphQL IDs, commit SHAs, parsed severities, URLs, and snippets, and to reply to inline threads, resolve threads, and minimize PR comments safely through the repository's configured GitHub CLI (`gh-work` / `gh-personal`, with `GH_TOKEN`/`GITHUB_TOKEN` stripped).

```bash
# List unresolved threads, resolved threads with new replies, and unaddressed PR comments (add --json for JSON, --all for all resolved threads too)
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --list

# Reply to an inline thread from a file (or "-" for stdin) without shell interpolation, then resolve
node SKILL_DIRECTORY/scripts/pr-threads.mjs --repo OWNER/REPO --reply PRRT_... --body-file reply.md --resolve PRRT_...

# Minimize an addressed PR conversation comment (e.g. an attributed review flag) as resolved
node SKILL_DIRECTORY/scripts/pr-threads.mjs --repo OWNER/REPO --resolve IC_...

# Apply an ordered batch of replies and resolutions
node SKILL_DIRECTORY/scripts/pr-threads.mjs --pr 123 --repo OWNER/REPO --batch replies.json

# Change only the named anchors in the current PR description
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --patch-body edits.json
```

`--batch` reads an array or `{"items":[...]}`. Use `-` to read JSON from stdin. Each item has an `id` and at least one action:

```json
[
  {"id":"PRRT_example","bodyFile":"reply.md","resolve":true,"expectedLatestCommentId":"PRRC_inspected"},
  {"id":"IC_example","resolve":true}
]
```

Use `body` for inline reply text or `bodyFile` for a UTF-8 file relative to the current directory. To resolve an inline thread with replies, copy `latestComment.id` from `--list --json` into `expectedLatestCommentId`. Without that ID, only a thread with no replies can be resolved. The helper checks again after posting a reply and skips resolution if another reply arrived. GitHub does not provide an atomic check-and-resolve operation.

The JSON receipt lists each item in order. `blocked` means the helper skipped the item. `uncertain` names an action that GitHub did not confirm. `partial` includes the posted `reply` and `resolved: false` when resolution was skipped or could not be confirmed. For a partial item, inspect the thread and resolve it separately if needed. Do not post the reply again. If a GitHub request fails, later items are `notAttempted`.

`--patch-body` reads an array of `{"oldText":"exact anchor","newText":"replacement"}` edits from a file or stdin (`-`). Each edit includes the changes from earlier edits. An absent or repeated anchor aborts the entire update. Set `"all":true` to replace every non-overlapping match for that anchor.

Exit codes for `pr-threads.mjs`: `0` success, `7` GitHub request failed or a batch item could not be completed, `64` invalid arguments, patch, or configuration.

## Inspect failed CI (`pr-logs.mjs`)

Pass a PR URL or number to inspect the failed checks on the current head commit. You can also pass one or more check, run, or job URLs:

```bash
node SKILL_DIRECTORY/scripts/pr-logs.mjs 123 --repo OWNER/REPO --max-lines 10
node SKILL_DIRECTORY/scripts/pr-logs.mjs https://github.com/OWNER/REPO/actions/runs/123456789 https://depot.dev/orgs/ORG/workflows/WORKFLOW_ID --json
```

The report includes failed jobs and steps, available GitHub check annotations, and the last 20 lines of failure context per job. Change the line count with `--max-lines`. PR inspection omits cancelled checks when another check failed. For GitHub Actions, the script tries `gh run view --log-failed` first. If the run is still in progress, it downloads logs for failed steps, or the job log when no failed step has a number.

Depot run and workflow reports use `depot ci diagnose --run`, as do multiple failed PR jobs in the same run. If an attempt is missing from the run diagnosis, the report labels it omitted only when Depot reports omissions, such as a positive `omitted_representative_count`. With no omissions, the report uses `depot ci diagnose --attempt` and still reads the failed steps. A single job also uses `--attempt`. Cancelled attempts skip diagnosis and step reads. Install and authenticate the Depot CLI to read Depot CI data.

`--json` prints the reports in a `results` array. Rerun commands are shown as argument arrays in JSON, or copyable commands in text. The script never executes them. For Depot job URLs, the retry command names the parent run and the selected job. For a workflow or run, it names the parent run and each workflow with failed jobs.

Exit codes: `0` inspection complete, `7` a request failed, `64` invalid arguments or configuration.

## Watch a workflow run (`watch-run.mjs`)

Use `scripts/watch-run.mjs` with `background_command` to wait on one GitHub Actions or Depot CI run. For GitHub Actions it reuses `watch-pr.json` / `WATCH_PR_GH` CLI routing, strips ambient `GH_TOKEN`/`GITHUB_TOKEN`, and applies the same rate-limit backoff as `watch-pr.mjs`.

```json
{"action":"start","command":"node SKILL_DIRECTORY/scripts/watch-run.mjs https://github.com/OWNER/REPO/actions/runs/123456789"}
```

- Name the run by URL (`https://github.com/OWNER/REPO/actions/runs/<id>`) or by numeric ID with `--repo OWNER/NAME` (defaults to the `origin` remote of the current directory).
- For Depot CI, pass the dashboard URL (`https://depot.dev/orgs/ORG/workflows/ID`). Run, workflow, job (`?job=ID`), and attempt (`?job=ID&attempt=ID`) links are supported. The watcher looks up the parent run and polls `depot ci status` at the same interval. GitHub deployment approval flags do not apply to Depot.
- `--interval SECONDS` sets the ordinary polling interval. The default is 60 and the minimum is 30 (lower positive values are clamped to 30 without error).
- `--timeout SECONDS` ends the watch after that time. It overrides the configured `timeoutSeconds`. If neither is set, the watch ends after 3600 seconds. `0` waits without limit. Depot URLs use the `*` setting if Depot does not report a repository.
- `--until-job NAME` (repeatable) matches a job name or `"Workflow / Job"`. Once all targets pass, it exits `0` even if a downstream deployment still needs approval. While a target is blocked at or behind an approval gate, it exits `6`. If any target fails, is cancelled, times out, or is skipped, it exits `4`.
- `--stop-at-waiting` exits `0` with `SETTLED: waiting at deployment gate (...)` once only this run's own approval jobs remain. Any failed or cancelled job still exits `4`. A gate on another run still exits `6`. With `--until-job`, a gate does not count as target success.
- `--wait-for-approval` keeps polling across approval gates until the run or targets finish or the watch times out. If you also pass `--stop-at-waiting`, `--wait-for-approval` takes precedence.
- `--once` evaluates the current state and exits without polling (run with `bash`).

While a run is waiting, the watcher logs any change immediately and repeats the unchanged status after 300 seconds on a poll.

By default the watcher exits `6` when deployment approval is required. The non-zero exit includes the verdict in the background completion notice. An automatic deployment timer without required reviewers keeps polling. So does a run that still shows `waiting` after GitHub cleared its pending deployments.

For a concurrency wait, the watcher uses [GitHub's concurrency queue](https://docs.github.com/en/rest/actions/concurrency-groups) to identify the holder. It keeps polling if the holder is running or GitHub does not expose enough information to confirm its approval gate. With `--until-job`, it checks the queue for pending targets and for locks that block the whole workflow. It ignores unrelated job queues.

The last output has at most 20 lines and 2048 bytes. It includes the run URL, head commit, and job counts. `active` includes queued and running jobs; `pending` means waiting for a concurrency slot. An own-run gate shows `environment: NAME (current_user_can_approve: true|false)` and links the waiting jobs. If GitHub withholds approval details, the watcher still reports the visible waiting status. For a concurrency blocker, each `blocking run:` line includes the holder's URL, commit, environment, and approval eligibility.

| Exit | First line | Meaning |
| --- | --- | --- |
| 0 | `PASSED` or `SETTLED: ...` | The workflow run succeeded, all `--until-job` targets passed, or `--stop-at-waiting` reached this run's own approval gate. |
| 4 | `FAILED` or `CANCELLED` | The workflow run or a job (or `--until-job` target) failed, timed out, was cancelled, or was skipped. |
| 6 | `BLOCKED: deployment approval required`, `BLOCKED: waiting at deployment gate (approval details unavailable)`, or `BLOCKED: concurrency is held by a run awaiting deployment approval` | Open the run named in the verdict to review the deployment. |
| 7 | `UNKNOWN: ...` | GitHub query failed, a `--until-job` target never appeared in a completed run, or the run ended in an unexpected non-success conclusion (`skipped` / `neutral`). |
| 8 | `TIMEOUT: ...` or `PENDING: ...` | The watch reached `--timeout`, or `--once` saw the run still in progress. |
| 64 | none | Wrong arguments or an invalid configuration file. The message is on stderr. |

## Configure it

The watcher reads `watch-pr.json` in the Pi agent directory (`${PI_CODING_AGENT_DIR:-~/.pi/agent}`), or the file that `WATCH_PR_CONFIG` names. Without the file, it runs `gh` and requires no reviewer. Copy [config.example.json](config.example.json) to begin.

Each key is `*` for every repository, an owner, or `OWNER/REPO`. Each value can contain:

- `gh`: the GitHub CLI executable for these repositories. The most specific key wins. `WATCH_PR_GH` overrides it for one run.
- `timeoutSeconds`: the default timeout for `watch-pr.mjs` and `watch-run.mjs`. Use a positive integer. The most specific key wins.
- `optionalChecks`: non-required check names (exact job name or `"Workflow / Job"`) treated as optional when `pending` or `cancelled`. The lists of `*`, the owner, and the repository all apply. Required checks and reviewer checks are never ignored, and explicit check failures still block with exit `4`.
- `reviewers`: reviewers that must sign off. The rules of `*`, the owner and the repository all apply.
  - `{"name", "check", "timeoutSeconds"?}`: a check with this name (or `${check} (<baseRef>)` on stacked PRs) must pass on the head commit. No per-head timeout applies unless configured.
  - `{"name", "author", "verdict", "pass", "commit", "timeoutSeconds"?}`: the newest comment or review by `author` that matches the `verdict` pattern must capture the text `pass`. The `commit` pattern must capture the head commit from the same text. A review that does not match `commit` counts for the commit that GitHub recorded for it. Each pattern is a JavaScript regular expression with one capture group. The default per-head timeout is 600 seconds.
  - For either rule, `timeoutSeconds` is a positive integer measured from the first poll that sees the head commit. A running or missing reviewer becomes unknown when the cap expires, even if GitHub also requires that check. The watcher exits `9 UNKNOWN` once other waits settle. The timeout never counts as a pass or waives branch protection.
- `mergeWithoutApproval`: `true` when the user may merge although GitHub requires an approving review. The default is `false`, and that state then blocks with exit 6.

The watcher rejects a file with an unknown key. `watch-pr.mjs`, `pr-threads.mjs`, `pr-logs.mjs`, and `watch-run.mjs` strip ambient `GH_TOKEN` and `GITHUB_TOKEN` before running the configured GitHub CLI so account-routing wrappers always use their selected account.

## Other watchers

For stacked PRs, start one `scripts/watch-pr.mjs` background job per PR so every PR in the stack uses the same `watch-pr.json` routing, required reviewers, checks, inline threads, and PR conversation comment checks. `gh pr checks --watch` and `gh run watch` remain useful only when the question is "did these checks finish" without repository routing, reviewer gates, comment tracking, rate-limit backoff, or manual deployment gates.
