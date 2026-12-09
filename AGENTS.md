# pi-pstack repository rules

- Target Apple Silicon macOS, Linux, and Android/Termux only; Windows and Intel macOS are unsupported.

- Never hand-edit `vendor/pstack/` or `upstream.json`; stage upstream updates via `scripts/sync-pstack.mjs`.
- When changing Pi-adapted resources under `skills/` or `agents/`, run `npm run record:overlay` so `pi/overlays/pstack.patch` stays in sync.
- Qualify changes with `npm run check:compat` (`check:sync`, `test`, `pack:check`) and `npm run smoke`, testing both the pinned official Pi (`package.json`) and the pinned `fitchmultz/pi` host (`scripts/qualify-hosts.mjs`). Never relax sync checks or support floors to pass an update.
