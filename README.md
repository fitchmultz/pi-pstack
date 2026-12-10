# pi-pstack

Pi package adapter for [Cursor's `pstack`](https://github.com/cursor/plugins/tree/main/pstack) by Lauren Tan (`poteto`).

## What this package provides

- **All 58 core `pstack` skills** (`./skills`), including `/skill:poteto-mode` (22 playbooks), all 24 `principle-*` skills, `/skill:how`, `/skill:why`, `/skill:architect`, `/skill:arena`, `/skill:swarm`, `/skill:interrogate`, `/skill:tdd`, `/skill:bro`, `/skill:unslop`, `/skill:no-comments`, `/skill:ketchup`, `/skill:recall`, `/skill:reflect`, `/skill:correct`, `/skill:teach`, `/skill:sharpen`, `/skill:in-your-own-words`, `/skill:figure-it-out`, `/skill:show-me-your-work`, `/skill:technical-writing`, `/skill:typescript-best-practices`, `/skill:benchmark-checklist`, `/skill:blast-radius`, `/skill:create-verification-skill`, `/skill:maintain-verification-skill`, `/skill:create-formal-verification-skill`, `/skill:maintain-formal-verification-skill`, `/skill:automate-me`, and `/skill:setup-pstack`. The package adds one Pi-owned skill, `/skill:watch-pr`. The principles and the command-only skills (`automate-me`, `in-your-own-words`, `ketchup-video`, `maintain-verification-skill`, `poteto-help`, `reflect`, and `setup-pstack`) stay out of the model's skill list; run them with `/skill:<name>` or through another skill's link.
- **Optional delegation profiles** (`./agents`): `poteto-agent` and `comment-sicko`. The profile-based `pi-subagents` npm package discovers them through `pi.subagents.agents` in the manifest. Native Pi does not consume this profile metadata. `@fitchmultz/pi-subagents` does not read profiles: its `delegate` tool takes the complete assignment, so include a profile's instructions or readable path as [`docs/harness/pi.md`](./docs/harness/pi.md) describes. No sibling's generic profiles are assumed or copied.
- **Pi harness adapter** ([`docs/harness/pi.md`](./docs/harness/pi.md)): defines task scope, workflow selection, native tool/path mappings, capability checks, standalone code cleanup, model inheritance, and `ponytail:` / `AGENTS.md` protections. Ordinary changes do not require architecture competitions or new tools. Explicit workflows preserve their checks and artifacts, with inline work labeled when an independent panel is unavailable.
- **Automated upstream sync & notifications**:
  - `.github/workflows/sync-upstream.yml` polls `cursor/plugins` (`pstack/`) every 6 hours. It validates a candidate without write credentials, then opens a PR for review instead of pushing to `main`. Conflicts or failed checks open an issue.
  - Pi's built-in interactive startup package checker detects new commits on `fitchmultz/pi-pstack` and displays the native `Package Updates Available` banner (`pi update --extensions`).
  - `extensions/index.js` also performs a non-blocking, cached (6h TTL) check against `cursor/plugins/pstack` on interactive startup and provides `/pstack-status` so upstream commits are surfaced even between scheduled sync runs. These notices distinguish upstream changes awaiting a reviewed sync from installable fork updates reported by Pi.

## Install

Requires Pi 1.9.0 or later and Node `>=24.22.3 <25 || >=26.13.1`, including the [November 2026 security fixes](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases). CI uses the latest Node 24 patch.

```bash
pi install git:github.com/fitchmultz/pi-pstack
```

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort and is not tested in CI; file an issue or PR if you hit a Windows issue.

The supported hosts are the latest official Pi release and the current `fitchmultz/pi` fork revision. Older Pi releases and other forks are not compatibility targets; the exact tested revisions are listed under [Maintenance](#exact-hosts-and-the-configured-provider).

## Standalone use and optional integrations

The package loads by itself on official Pi and the Pi fork. Inline skills such as `unslop`, `tdd`, the principles, and the style portion of `poteto-mode` need no other extension.

Use `/pstack-mode` to open Pi's mode picker, or `/pstack-mode on|off|status` directly with argument completion. An enabled mode appears in Pi's status area. The setting applies to the current session branch. Saved sessions restore the setting on resume and when navigating the session tree. The mode uses proportional planning, plain explanations, and verification of the actual outcome. Routine work does not require principle citations, skip ledgers, or delegation disclaimers. Explicit review and multi-model workflows still report what actually ran. This mode does not supply delegation or waive prerequisites; `/skill:poteto-mode` remains available for a one-time invocation.

The bundled workflows and playbooks can use authorized delegates or run inline. Inline work preserves the checks and artifacts but is not an independent or parallel panel. Direct invocations and nested skill reads follow the same execution contract. Pi advertises 28 skills to the model; the 24 principles and the seven command-only skills remain directly invocable.

With the profile-based `pi-subagents` npm package, discover its advertised `subagents_enable` loader and profiles before delegating. With `@fitchmultz/pi-subagents`, use its actual `delegate` and run-control tools. Availability does not prove permission, completion, or model diversity.

Delegated workers, reviewers, candidates, judges, and continuations run in the background. Launch independent work together, continue the main task, and use completion notifications rather than polling. If the next step needs a pending result, end the turn without claiming the task is complete. Both bundled profiles select background execution. Provider-specific launch, resume, and cancellation behavior is described in [Keep the main agent responsive](./docs/harness/pi.md#keep-the-main-agent-responsive).

Optional providers include `pi-subagents` for delegation, `pi-fitch-kit` for dialogs (`ask_question`), `pi-posthorse` for notes/history, `fitchmultz/pi-session-finder` (`git:github.com/fitchmultz/pi-session-finder`, providing the deferred `session_finder` tool and `/find-session`; distinct from the unrelated command-only `pi-session-finder` npm package) for prior-session search, `pi-agent-skills` for additional cleanup/browser guidance, `macuse` for native app driving, and the Pi fork's `background_command` for detached finite watchers. Use only available tools and their actual schemas. Ordinary questions, task-owned files, native shell commands, and repository-owned verification drivers cover their corresponding standalone cases. A missing required live driver or scheduler remains a real gap.

Use Pi's visible tools and advertised discovery to find capabilities. The package exposes `pstack_opinion` to ask a configured `provider/model` for a text-only opinion on supplied material. It is a deferred tool: load it with Pi's `tool_search` before the first call. pstack activates `tool_search` when a session starts or moves to another tree branch, unless that branch recorded turning it off. When neither `tool_search` nor `codemode` is active, the tool cannot be called. pstack checks as each run starts, after every extension's session start handling, and warns once. An opinion has no tools or independent access to the repository and is not a substitute for delegated work or verification.

`pstack_opinion` accepts an optional `thinking` field for that request, without changing global settings. For example, pass `model: "provider/model-id"` and `thinking: "max"` as separate fields, not `model: "provider/model-id:max"`.

In persistent sessions on the Pi fork, `pstack_opinion` returns a background receipt immediately. Continue independent work while Pi waits for the model. Pi delivers the answer or error automatically and records its usage once. A receipt is not a completed opinion.

Delivered opinions use a bounded card preview. Ctrl+O expands the full answer, and the Pi fork's compact view uses two rows. The complete opinion stays in the session. See [Opinion model contract](./docs/opinion-model-contract.md) for the isolation, background-delivery, and preview-card contract.

Call the tool directly for background work. Nested callers such as `codemode`, official Pi, and one-shot print/JSON sessions default to foreground; pass `background: false` when a direct call must await the answer, and let nested callers own background execution themselves. Explicit `background: true` requires a direct model-issued tool call on the fork's native background-run API and a host that stays open for completion. Stopping, reloading, leaving the session branch, or exiting cancels pending opinions. Runs do not survive a process restart.

`/skill:make-bot-ui` guides creation of a user-owned browser UI, authenticated webhook, and dedicated Pi RPC session. It starts no listener when pstack loads. A requested remote-access or unattended deployment still needs the user's real network and host setup.

The bundled profiles inherit the session model instead of pinning a credentialed provider. Existing explicit choices in `~/.pi/agent/pstack-models.md` still take precedence. Diverse-model panels require actual available models; they do not invent routes or silently collapse to one family.

## Waiting on a pull request

`/skill:watch-pr` is a Pi-owned skill; it is not part of upstream `pstack`. Its watcher, `skills/watch-pr/scripts/watch-pr.mjs`, waits until one GitHub pull request is ready to merge or blocked. It runs on Node without other dependencies and only reads from GitHub.

```bash
node /path/to/pi-pstack/skills/watch-pr/scripts/watch-pr.mjs https://github.com/OWNER/REPO/pull/123
```

The last output is a verdict of at most 20 lines and 2048 bytes: `READY`, `MERGED`, `BLOCKED: <reason>` or `UNKNOWN: <reason>`, then the head commit, check counts (including any optional/ignored checks), required reviewers (including check run links on rejection), unresolved inline review threads and resolved threads with newer non-author replies (with short commit SHA, `head`/`older` status, and parsed severity tag when present), unaddressed PR conversation comments (attributed review flags, human reviewer comments, and severity-tagged bot findings), and merge state. Pass `--required-checks-only` to let non-required pending or cancelled checks (such as manual-approval deploy jobs) settle without bypassing GitHub's declared required status checks, configured reviewers, or explicit failures. A commit whose expected checks have not started is never `READY`. For stacked PRs, start one `watch-pr.mjs` watcher per PR so every PR uses the same rules. Companion CLIs reuse the same shared repository routing (`repo-config.mjs` and `gh-client.mjs`): `skills/watch-pr/scripts/pr-threads.mjs` lists unresolved inline threads, re-surfaced resolved threads, and unaddressed PR comments, replies to inline threads (`PRRT_...`), and resolves threads or minimizes PR comments (`IC_...`) as resolved. [The skill](skills/watch-pr/SKILL.md) lists the exit codes and decision rules.

`watch-pr.json` in the Pi agent directory selects the GitHub CLI and the required reviewers for each owner or repository. Start from [the example](skills/watch-pr/config.example.json). Without the file, the watcher runs `gh` and requires no reviewer.

For a one-time status check, use `watch-pr.mjs --once` with one or more PRs and add `--json` for structured output. Use `pr-threads.mjs --batch` for ordered replies and resolutions, or `--patch-body` to replace exact anchors in the current PR description. See [the review-thread commands](skills/watch-pr/SKILL.md#manage-review-threads-and-pr-comments-pr-threadsmjs) for the input formats.

## Waiting on a workflow run

`skills/watch-pr/scripts/watch-run.mjs` watches a GitHub Actions or Depot CI run. For GitHub Actions, it exits `6` with `BLOCKED: deployment approval required` for the run's own gate, or `BLOCKED: concurrency is held by a run awaiting deployment approval` if another run holds the concurrency slot. The bounded verdict (20 lines, 2048 bytes) names the environment and whether the current GitHub account can approve. For a concurrency blocker, it also shows the holding run's URL and commit. Automatic wait timers and concurrency waits behind running jobs continue polling.

Use `--wait-for-approval` to keep polling through approvals. Use `--stop-at-waiting` to exit `0` with `SETTLED: waiting at deployment gate (...)` when only the watched run's own approval jobs remain. It still exits `6` for another run's gate. `--until-job NAME` exits `0` when the target jobs pass, even if a downstream deployment still needs approval. If a gate blocks a target, the watcher exits `6` unless you pass `--wait-for-approval`. See [the workflow run watcher reference](skills/watch-pr/SKILL.md#watch-a-workflow-run-watch-runmjs) for all verdicts and flags.

Use `skills/watch-pr/scripts/pr-logs.mjs` with a PR or CI URL to find the failed jobs, steps, annotations, log excerpts, and rerun commands. See [the CI log commands](skills/watch-pr/SKILL.md#inspect-failed-ci-pr-logsmjs) for GitHub Actions and Depot CI examples.

## Synced workflow changes in 0.15.29

- `/skill:create-formal-verification-skill` creates a project-local verification skill; `/skill:maintain-formal-verification-skill` checks for drift after code changes. Both can run without delegation. Actual verifier tooling must be available separately; this package does not bundle a model checker or prover. Generated-input testing is not an exhaustive proof.
- `/skill:sharpen` now rewrites the prompt for a deeper task instead of executing the task. `/skill:ketchup` keeps every waiting item individually decidable.
- `/skill:setup-pstack` offers formal-verification setup only on acceptance. Pi's adapter and existing approval gates still apply.

## Maintenance

```bash
npm ci --ignore-scripts        # Install the pinned development dependencies
npm run sync                   # Fetch upstream and stage a three-way merge
npm run sync -- --continue     # Publish the reviewed candidate locally
npm run check:compat            # Check offline rendering, discovery, and pack
node scripts/qualify-hosts.mjs  # Qualify both supported Pi hosts and providers
```

`vendor/pstack/` contains the exact source tree recorded in `upstream.json`; `pi/overlays/pstack.patch` holds Pi-owned changes. `check:sync` renders them offline and compares the generated inventory, file contents, and executable modes. Git-ignored local artifacts, such as installed helper dependencies, are not part of that inventory or the recorded overlay. To change Pi instructions, edit the generated resources, run `npm run record:overlay`, and review the resulting patch and generated diff.

Npm normally omits `.gitignore` files. The package includes its root ignore rules through `.npmignore`, which must stay aligned with `.gitignore`; omitted upstream ignore files have their bytes and modes recorded in `upstream.json` so an unpacked package can reconstruct the same source tree offline. A Git checkout must contain the original upstream files.

`npm run sync` prints the upstream change inventory and commands for inspecting both the upstream diff and the staged Pi rendering in `.pstack-sync/worktree`. Review every upstream change and every changed adapted section, including clean merges. Resolve conflicts there and `git add` the resolutions. Classify unknown additions in `.pstack-sync/review.json`; preserve removed skills in the staged worktree unless their removal is explicitly approved in that file. `--continue` validates the complete candidate before replacing generated paths and restores the previous files if publication fails. It never advances provenance on an unresolved conflict or unapproved removal.

The scheduled PR includes the change inventory for the same review. GitHub may require a maintainer to approve the PR's workflow runs because the PR is created with `GITHUB_TOKEN`; the preparation job already runs the compatibility and exact-host checks with read-only permissions.

Set `PI_HOST_INDEX=/absolute/path/to/pi-coding-agent/dist/index.js` to qualify a particular host. Native tests use an isolated packed package, HOME, and agent directory, without external inference. The named test baseline protects the initially reviewed commands; native discovery must expose every bundled skill. SDK queue checks exercise expansion of the synced formal-verification and sharpen commands without launching a model.

`exact-hosts` also qualifies the profile-based `pi-subagents` npm package's loader on both hosts in a separate install prefix. To include that regression locally, set `PI_SUBAGENTS_INDEX=/absolute/path/to/pi-subagents/bundle/index.js` when running `npm run smoke`, with `PI_HOST_INDEX` pointing to its host. Without that variable, that subtest is skipped; the standalone checks still run. The integration checks packed-profile discovery through the provider's public `subagent` tool and its dynamic/eager loadout, without launching workers.

### Exact hosts and the configured provider

CI's `exact-hosts` job runs `node scripts/qualify-hosts.mjs`. The upstream sync runs the same script on the candidate before opening a PR, so a failure opens its sync-failure issue instead. Both runs use the exact host and provider pins in [`scripts/qualify-hosts.mjs`](https://github.com/fitchmultz/pi-pstack/blob/main/scripts/qualify-hosts.mjs):

- the exact official Pi version declared in `devDependencies` in `package.json`;
- the pinned `fitchmultz/pi` revision, built and validated by that fork's documented staged release installer (`scripts/install-fork.mjs --stage`), which never selects the build;
- the pinned `@fitchmultz/pi-subagents` revision, installed by Pi's own `pi install git:…`, which runs the provider's pinned `prepare` build;
- the pinned profile-based `pi-subagents` npm package, in a separate install prefix that contains no second Pi because its Pi peers are optional.

It then runs `npm run smoke` on each host with `PI_FITCH_SUBAGENTS_INDEX` and `PI_SUBAGENTS_INDEX` set, so both provider subtests run there. The `@fitchmultz/pi-subagents` subtest loads that package through Pi settings and checks that `delegate` and `agent_runs` are active and come from that package, and that `/skill:how` reaches Pi's model check both with and without those tools. Pi's built-in faux model then drives one offline delegation from the parent to a real child process and back. To run it locally, set `PI_FITCH_SUBAGENTS_INDEX=/absolute/path/to/pi-subagents/dist/index.js` along with `PI_HOST_INDEX`; without that variable, this subtest is also skipped.

Limits: the faux model proves delegation wiring, not live-model behavior, and no model credentials or paid inference calls are used. Set `PI_PSTACK_HOSTS_CACHE_DIR` to a dedicated empty or previously populated `qualify-hosts` directory (as CI does via `actions/cache`) to reuse staged host and provider installs when the pins are unchanged; the script replaces owned cache contents on pin updates and refuses unowned non-empty directories. Building the hosts needs network access, Node 24.22.3 or later in the 24.x line with npm, and the fork installer's prerequisites, including tmux and Git 2.40 or later (the fork's source archive uses `git archive --mtime`). The fork build fetches its model catalog when it runs, so that catalog can differ from an installed release of the same commit; the offline smoke does not exercise live-model or catalog behavior.

To change the official Pi pin, update `devDependencies` in `package.json` and regenerate `package-lock.json` with npm. Change the fork and provider pins only in `scripts/qualify-hosts.mjs`.

## License

MIT. Upstream `pstack` is Copyright (c) 2026 Lauren Tan (see [`LICENSE`](./LICENSE)).
