# Opinion model contract

`pstack_opinion` (`extensions/index.js`) is a single supplied-text consultation, not a second tool-using Pi agent.

## Enforced boundaries

- **Zero tools or execution loop:** Calls `ctx.modelRegistry.streamSimple` once with no tool declarations and no `executeTool` handler. It cannot inspect files, run commands, drive UIs, or delegate work. `error`, `aborted`, and `toolUse` stop reasons return `isError: true`.
- **Explicit context isolation:** Builds one text-only user message from `question` and optional `context` under a fixed system prompt. It inherits no parent transcript, system prompt, `AGENTS.md`, skills, or image/multimodal blocks, and never opens paths or URLs mentioned in text.
- **Explicit model and thinking selection:** Requires an exact configured `provider/model` ID via `ctx.modelRegistry.find` (no fuzzy fallback or parent-model inheritance). Optional `thinking` (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) forwards to `SimpleStreamOptions.reasoning` without mutating global Pi settings; never append `:<level>` to `model`.
- **No pstack-invented numeric caps:** Imposes no custom input/output token, temperature, timeout, or provider allowlist beyond the selected model and provider's own limits. Only final `type === "text"` blocks are projected into the tool output while token usage is preserved.
- **Session-owned background lifecycle:** On persistent Fitch Pi `tui`/`rpc` sessions, direct model-issued calls default to `ctx.runInBackground("pstack-opinion", run)` and return a receipt immediately; stopping, reloading, leaving the branch, or exiting cancels pending runs. Nested callers (such as `codemode`), official Pi, and one-shot print/JSON modes default to foreground, and explicit nested `background: true` is rejected.

## Completion-card contract

Both supported hosts expose `registerMessageRenderer("pstack-opinion", renderer)`:

- Collapsed previews cap body output at **5 visual lines** via `truncateToVisualLines` after Markdown layout (stripping terminal escape and unsafe C0/C1 control characters first) and show the expand hint only when lines are omitted.
- On Fitch Pi compact view (`options.compactView === true`), native `CompactPreview` reduces collapsed cards to two rows while expanded cards show full Markdown.
- Presentation truncation never mutates the saved custom message in the journal or model context. `Ctrl+O` (`app.tools.expand`) expands globally; left-clicking toggles per-card expansion state.
