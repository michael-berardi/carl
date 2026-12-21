# Carl — Native Clack Sources (`1.0.10`)

This directory contains the native [Clack 0.4.1](https://github.com/michael-berardi/clack) implementation of **Carl `1.0.10`**: a single compiled binary (`~600 KB`) with zero Node.js runtime, strict contract verification (`clack verify --strict`), and the embedded framework-free Carl Web App PWA.

Like Carl itself, it is **private, free, and neutral**: zero hardcoded model or provider defaults, zero private names, and zero telemetry.

## Build, Verify, and Test

```sh
python3 scripts/sync-portal-assets.py   # sync embedded Web App PWA from src/portal/static/
clack verify --strict .                 # 186 proved, 151 runtime checked, 0 unproved, 0 unsafe
clack test .                            # 22 native unit tests
clack build --release -o clack/build/carl .
bash clack/tests/test_carl_clack.sh     # 172 end-to-end, security, neutrality & benchmark checks
```

## Modules

- `src/main.cl` — CLI dispatch (`gateway`, `init`, `setup`, `doctor`, `status`, `ask`, `prompt`, `policy`, `send`, `schedules`, `reflect`, `post`, `login`, `logout`, `app`, `update`)
- `src/gateway.cl` — multi-threaded HTTP/1.1 server, constant-time Bearer auth, `/health`, `/v1/*`, `/carl/*`, public PWA routing
- `src/portal.cl` + `src/portal_assets.cl` — embedded Web App PWA (`index.html`, `app.css`, `app.js`, `icon.svg`, `manifest.webmanifest`, `sw.js`) and `/carl/*` Portal API
- `src/conversations.cl` — `~/.carl/sessions/` transcript storage compatible with existing Carl homes
- `src/schedules.cl` — `~/.carl/schedules.json` (`{"jobs":[...]}`) scheduler, interval parser, and waste audit
- `src/psyche.cl` — `self.md`, `persona.md`, `integrated.md`, `shadow.jsonl`, `decisions.jsonl`, and reflection
- `src/policy.cl` + `src/approvals.cl` — contract-verified policy classifier and single-use SHA-256 approval tokens
- `src/sandbox.cl` — macOS Seatbelt profile protecting `~/.carl`, `~/.ssh`, `~/.aws`, `~/.gnupg`, and Keychain
- `src/telegram.cl` + `src/channels.cl` — Telegram Bot API long polling with inline tap-to-approve cards, plus Slack and Discord delivery
- `src/runner.cl` — neutral native Gauss runner
- `src/config.cl`, `src/update.cl`, `src/post.cl`, `src/util.cl` — config, structured logs, self-updater, drafts, and helpers
