# pi-pstack repository rules

- Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort and is not tested in CI; file an issue or PR if you hit a Windows issue.

- Never hand-edit `vendor/pstack/` or `upstream.json`; stage upstream updates via `scripts/sync-pstack.mjs`.
- When changing Pi-adapted resources under `skills/` or `agents/`, run `npm run record:overlay` so `pi/overlays/pstack.patch` stays in sync.
- Qualify changes with `npm run check:compat` (`check:sync`, `test`, `pack:check`) and `npm run smoke`, testing both the pinned official Pi (`package.json`) and the pinned `fitchmultz/pi` host (`scripts/qualify-hosts.mjs`). Never relax sync checks or support floors to pass an update.
