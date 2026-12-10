---
name: setup-pstack
description: Configure pstack's optional per-role model choices and reasoning budget for Pi. Use for /skill:setup-pstack, "configure pstack models", or changing pstack's model choices.
disable-model-invocation: true
---

# Setup pstack

Read [the Pi execution contract](../../docs/harness/pi.md). This skill configures pstack's optional instructions, not Pi's global model or authentication settings. Without a configuration, jobs inherit the current session model.

## Steps

1. Inspect the selected host's available model catalog, for example with `pi --list-models`, and the selected delegation provider's actual model and reasoning options. A listed model is not proof that credentials or entitlement work. If discovery is unavailable, ask for the missing information rather than inventing model IDs.
2. Read `~/.pi/agent/pstack-models.md` if it exists and preserve its choices as the starting point. Drop any retired role lines (such as `hardest tasks`, `how explorer`, `how explainer`, `why investigators`, `why synthesizer`, `reflect tooling`, `reflect judgment, divergent, synthesizer`, or `architect runners`) and list what you dropped. Do not change the user's model or authentication settings.
3. Resolve target role choices from the user's request, existing `~/.pi/agent/pstack-models.md`, and verified available `provider/model` IDs (using `inherit-parent` where no explicit override is needed; relevant roles include `feature, refactoring`, `bug-fix`, `perf-issue`, `hillclimb`, `judgment and prose`, `arena runners`, `arena cross-judge pool`, `swarm workers`, and `interrogate reviewers`). Ask only when a material user preference remains ambiguous; do not print a proposed Markdown table in chat or pause for confirmation before writing.
4. Write `~/.pi/agent/pstack-models.md` as a plain Markdown record of the budget and `role: choice` lines, preserving unrelated content the user wants to keep. Reload or start a new session if required for changed resources.
5. Verify the file and report `Now → After` concisely (including any unverified model access or retired roles dropped).

A project can also use `/skill:create-verification-skill` or `/skill:create-formal-verification-skill` for real-app and formal proof when those are relevant to the user's goal. Neither is required to configure models.
