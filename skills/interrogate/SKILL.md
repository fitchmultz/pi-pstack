---
name: interrogate
description: "Adversarial or multi-model review that tries to break a change or design; only findings proven by a run survive."
---

# Interrogate

Read [the Pi execution contract](../../docs/harness/pi.md) once when needed for this session.

Adversaries try to break a change or a design. A finding survives only when a run proves it. Report the findings. Do not apply fixes.

## Frame

The scope is what the user names; otherwise it is the branch diff from its merge base with the base branch through the working tree. Infer intent from the user's message, commits, and PR description; ask only when intent is genuinely ambiguous.

## Attack passes

Run Phase A steps 3 and 4 and Phase B of the **arena** skill with distinct adversarial lenses. Use configured `interrogate reviewers` choices when available. Give each authorized reviewer an isolated copy of the scope, including uncommitted changes, and this brief. Without a provider, run the same attack passes serially yourself; keep their repros separate and label the review self-performed.

> Break this change. Prove each finding with a run against the real code, such as a failing test, a repro script, or command output that shows the wrong behavior. For a design or plan, run a prototype or probe the current tree. Keep repros in your own worktree. Report each finding with a title, the exact command, the output it printed, and the output the intent requires. Leave out anything you did not run. That covers style, naming, structure, and risks that need a future change to matter. No findings is a valid result.

## Verify

Verify each finding per arena Phase F by rerunning its command. Keep a finding when the output shows the failure and the failure breaks the intent. Drop the rest. Merge findings that share a root cause.

Skip arena Phases C, D, and E. Attack passes find different failures, so the verdict keeps every verified finding, not one reviewer's list.

## Output

Return terse ranked verified findings (or `"no verified findings"`), stating what breaks, the repro command + key failure output, and whether passes were independent or self-performed. Keep full command logs and dropped-finding breakdowns in a note or report file when writable rather than dumping them into chat.
