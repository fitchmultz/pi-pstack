---
name: watch-pr
description: "Wait for PR checks, reviews, or merge readiness; list, reply to, or resolve review threads (pr-threads); watch runs (watch-run); inspect failed CI (pr-logs)."
---

# Watch a pull request

Read [the Pi execution contract](../../docs/harness/pi.md) only when invoking upstream pstack playbooks.

Use the four read-only/helper scripts under `scripts/` instead of custom `gh` polling loops:
- `scripts/watch-pr.mjs`: poll a PR until head-commit checks, configured reviewers, threads/comments, and GitHub merge state are ready (or blocked). Never merges, comments, reruns, or resolves.
- `scripts/pr-threads.mjs`: list, reply to, or resolve inline review threads (`PRRT_...`) and PR comments (`IC_...`), or patch PR descriptions safely.
- `scripts/pr-logs.mjs`: inspect failed GitHub Actions or Depot CI checks/jobs on the head commit.
- `scripts/watch-run.mjs`: poll a GitHub Actions or Depot CI run until completion or an approval gate.

All four scripts strip ambient `GH_TOKEN`/`GITHUB_TOKEN` and route through `watch-pr.json` (`~/.pi/agent/watch-pr.json` or `WATCH_PR_CONFIG`; see [config.example.json](config.example.json)).

## Watch a PR (`watch-pr.mjs`)

Run one background watcher per PR via `background_command`, then do other work or end the turn (never poll the job; on hosts without `background_command`, run via `bash` with `--timeout` below the tool deadline):

```json
{"action":"start","command":"node SKILL_DIRECTORY/scripts/watch-pr.mjs https://github.com/OWNER/REPO/pull/123 --sha HEAD_SHA --interval 60"}
```

- **Sequencing rule:** always finish `pr-threads.mjs` replies/resolutions or `gh pr comment`/review mutations **before** starting `watch-pr.mjs`—never batch them together, or the first poll can race ahead and exit `3`.
- **Key flags:** `--repo OWNER/NAME` (when passing a PR number without a matching `origin`), `--sha $(git rev-parse HEAD)` (wait for GitHub to reflect a fresh push; follows newer pushes automatically), `--interval 60` (default `60`, clamped `>= 30`), `--timeout SECONDS` (default `3600` or config; `0` = no limit), `--required-checks-only` (ignore pending/cancelled non-required checks while still failing on explicit check failures; fails closed `9 UNKNOWN` if base branch has no required status checks), `--once [--json]` (evaluate current state and exit; accepts multiple PRs).
- **Completion notice:** exit `0` (`READY` or `MERGED`) prints no notice body; inspect the commit via `background_command` `status` if needed. `READY` reflects GitHub gates on the reported commit, not user merge authority or holds.
- **Merge queue:** if queued in GitHub's merge queue, the watcher stays active until `MERGED` (`0`), queue check failure (`4`), or queue ejection (`4`/`6`).

| Exit | Verdict | Action |
| --- | --- | --- |
| `0` | `READY` or `MERGED` | All checks, configured reviewers, threads/comments, and merge state passed on the reported commit, or PR merged. |
| `2` | `BLOCKED: merge conflicts ...` | Rebase/merge base and resolve conflicts. |
| `3` | `BLOCKED: ... threads / PR comments` | Address and resolve open inline threads (`PRRT_...`), reply to `[resolved, new reply]` threads, and minimize (`IC_...`) or link/quote-reply to blocking PR comments via `pr-threads.mjs`. |
| `4` | `BLOCKED: N checks failed` | Inspect via `pr-logs.mjs`, fix, push, and restart watcher with `--sha`. |
| `5` | `BLOCKED: timed out / not ready` | Check what remained pending (including rate-limit waits). |
| `6` | `BLOCKED: ...` | Draft, closed, changes requested, behind base branch, or missing required human approval. |
| `7` | `BLOCKED: GitHub query failed` | Check network/auth for the reported GitHub CLI. |
| `8` | `BLOCKED: NAME did not sign off` | Inspect the linked reviewer check run or review comment, remediate, and restart watcher. |
| `9` | `UNKNOWN: ...` | Readiness unproven (e.g. reviewer hit its `timeoutSeconds` cap). For a stalled Greptile review (`no review on <sha> after 600 s`) when CI and other required reviewers are green: check recent repo PRs for a stall, try at most one `@greptileai` retrigger on that head, and if it still fails to start, ask the user whether to merge without Greptile. |
| `64` | invalid args / config | Check stderr. |

## Manage review threads and PR comments (`pr-threads.mjs`)

```bash
# List unresolved threads, [resolved, new reply] threads, and unaddressed PR comments (--json for IDs, --all for all)
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --list

# Reply from file/stdin ("-") without shell interpolation and resolve
node SKILL_DIRECTORY/scripts/pr-threads.mjs --repo OWNER/REPO --reply PRRT_... --body-file reply.md --resolve PRRT_...

# Ordered batch of replies/resolutions from file or stdin ("-")
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --batch - <<'EOF'
[{"id":"PRRT_...","body":"Fixed in abc1234.","resolve":true,"expectedLatestCommentId":"PRRC_..."},{"id":"IC_...","resolve":true}]
EOF

# Anchored PR body edits ([{"oldText":"...","newText":"...","all":false}]) from file or stdin ("-")
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --patch-body edits.json
```

- Pass `expectedLatestCommentId` (from `--list --json` `latestComment.id`) when resolving an existing multi-comment thread in `--batch`; the script rechecks before posting/resolving so concurrent replies are not buried.
- Inspect batch JSON receipts (`ok`, `blocked`, `partial`, `uncertain`, `notAttempted`); never re-post a `partial` item's reply when only resolution needs a retry.
- Exit codes: `0` success, `7` GitHub error or incomplete batch item, `64` usage/patch/config error.

## Inspect failed CI (`pr-logs.mjs`)

```bash
node SKILL_DIRECTORY/scripts/pr-logs.mjs https://github.com/OWNER/REPO/pull/123 --max-lines 20
node SKILL_DIRECTORY/scripts/pr-logs.mjs https://github.com/OWNER/REPO/actions/runs/123 https://depot.dev/orgs/ORG/workflows/ID --json
```

Prints failed jobs/steps, annotations, last N failure lines (default `20`), and copyable rerun commands (never executes reruns). Uses `gh run view --log-failed` (or job/step log fallback while in progress) for GitHub Actions and `depot ci diagnose` for Depot CI. Exit codes: `0` ok, `7` query failed, `64` usage/config error.

## Watch a workflow run (`watch-run.mjs`)

```json
{"action":"start","command":"node SKILL_DIRECTORY/scripts/watch-run.mjs https://github.com/OWNER/REPO/actions/runs/123 --interval 60"}
```

Accepts a GitHub Actions run URL (or numeric ID + `--repo OWNER/NAME`) or Depot CI URL (`workflows/ID`, optional `?job=`/`&attempt=`). Supports `--interval` (default `60`, min `30`), `--timeout` (default `3600`, `0` = unlimited), `--until-job NAME` (repeatable), `--stop-at-waiting` (exit `0 SETTLED` at own deployment gate), `--wait-for-approval`, and `--once`.

Exit codes: `0` `PASSED` / `SETTLED`, `4` `FAILED` / `CANCELLED`, `6` `BLOCKED` (deployment approval gate on this run or concurrency holder), `7` `UNKNOWN`, `8` `TIMEOUT` / `PENDING` (`--once`), `64` usage/config error.
