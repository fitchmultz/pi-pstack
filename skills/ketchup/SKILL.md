---
name: ketchup
description: "Catch the user up on what changed since their last message, in plain words, and list each decision waiting on them."
---

# Ketchup

Read [the Pi execution contract](../../docs/harness/pi.md) once when needed for this session.

Catch the user up on what changed in this chat since the last message they wrote before `/skill:ketchup`, and surface any decision genuinely waiting on them so they can decide from your reply alone. Notifications and subagent results are not user messages.

Use plain words, short sentences, and zero internal plumbing: state **what changed for the user** (`Now -> After`), not how you implemented it ("the tests pass", not "CI is green"; omit hashes, file paths, command flags, and test counts unless the user needs one to act).

## 1. Gather current truth (read-only)

Do not edit code, start jobs, or post externally during `/skill:ketchup`. Check the live state of every PR, CI/deploy run, or delegated child touched since the user's last message, recheck any still-open user-owned decision raised earlier in the conversation (even before their last message), and verify every number against its source.

Only include an **action item** for a call or step exclusively owned by the user (a real product choice, an unapproved/irreversible action, or missing access)—including unresolved user calls from earlier turns. Work you can finish yourself is not an action item—name it in one short line instead. Never invent decisions to pad the reply.

## 2. Write a terse reply

- **Opening line:** one short sentence naming what waits on the user, or saying nothing does (if nothing changed and nothing waits, say so and stop).
- **What happened (`<100 words`):** 3–6 terse bullets covering each requested outcome (`done`, `in progress`, `failed`, or `unverified` in plain speech, plus any bug found and fixed along the way). Embed inline screenshots or videos only when a visible UI change produced them (or a compact `<=6`-box diagram only when a dependency/stack is clearer visually than in prose—never a Markdown table).
- **Waiting on the user (if any):** one crisp bullet per genuine user-owned call with its PR/issue link, **one clear recommendation** (state options and tradeoffs only when two paths reflect a real user preference rather than a technical winner), and concrete user impact/risk when non-obvious.
