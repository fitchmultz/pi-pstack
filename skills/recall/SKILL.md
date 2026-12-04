---
name: recall
description: "Rebuild recent working context from history, live state, and shared records into a brief. For 'where did I leave off'."
---

# Recall

Read [the Pi execution contract](../../docs/harness/pi.md). Use authorized investigators when available, or investigate inline and report the loss of independence and parallelism.

**Before you start or resume work, you rebuild the user's recent working context and hand back a tight capsule of where things stand now and what to do next.**

Keep it tight and on-topic. Read only what the in-scope threads need, then stop.

Your context lives in two records. Your own chat history holds what you did and decided. The shared record holds everything that happened around the same code under other names: the symptoms users keep reporting, the fixes that shipped and got reverted, the errors still firing in prod. That second record lives in source control, the issue tracker, chat and issue channels, long-form docs, and error tracking. A feature with a long bug tail keeps most of its story there, so don't reconstruct it from your transcripts alone.

Use Pi's advertised `history` and `notes` tools when present for the current session, and `session_finder` from `fitchmultz/pi-session-finder` (or another advertised session-search tool loaded via `tool_search` or called from `codemode`, when available) to search and inspect prior local sessions across working directories and child runs before falling back to the current session's supplied path or explicitly selected workspace journals under `${PI_CODING_AGENT_DIR:-~/.pi/agent}/sessions/`. Never read unrelated workspace histories without authorization. If history is unavailable, use the current conversation and live state and disclose the gap.

1. Classify, then route. One specific prior chat to resume is the `session-pickup` playbook, not this. Turning habits into a durable skill is `automate-me`. A human-readable summary of your work is a different task. Recall loads working context across recent chats before you act. If the user already gave you a full state capsule (paths, branch, the change), use it and skip the mining.
2. Lock the requested window, topic, and workspace. State any interpretation of "recent"; never quietly turn "all" into a smaller range.
3. Search scoped history for the topic, then read relevant entries. Use authorized investigators over distinct slices, or do the same work inline. Record the user's goal, decisions, open threads, corrections, and artifacts with history entry or session identifiers; do not treat unverified agent summaries as current state.
4. For a named target, sweep relevant shared sources for current state, prior attempts, and user reports. Give each available source to an authorized investigator, or search the sources serially yourself; note unavailable sources and null findings. For pure activity recall, history and live state can suffice.
5. Verify against live state. Take the PRs, branches, and tickets that the mining and the sweep surfaced and check them with `git` and `gh`. When the answer hinges on what an agent actually did (the tools it ran, files it read, errors it hit), read the full transcript, not just a trimmed local copy.
6. Write the brief to the contract below. Group by thread. Stay on the named topic.

## Output contract

Lead with the capsule, then the thread status, then the problems, then the next move. Deeper detail goes below or gets cut.

- **Capsule.** At most 5 bullets. What this work is and where it stands overall.
- **Threads.** One line each, prefixed with exactly one status tag: `[merged #N]`, `[open PR #N]`, `[in flight <branch>]`, `[verified, uncommitted]`, `[reverted #N]`, or `[planned, not started]`. A thread with no tag is not done yet, so tag it.
- **Problems.** At most 5, the recurring ones. Include the symptoms users keep reporting and any fix that shipped and was reverted, so the next attempt starts where the last one failed.
- **Next move.** The single most useful next action, concrete.

An adjacent feature or ticket stays out unless it blocks this one. When the capsule and thread lines outgrow a screen, cut detail before you cut threads. Write the brief through the **unslop** skill, cite chat findings by UUID and shared-record findings by their source (PR #, ticket ID, chat permalink, error-tracker issue), and sanitize private context before any public output.

**Reply:** the brief, to the contract above.
