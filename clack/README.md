# Carl — Native Clack Sources (`1.0.32`)

This directory contains the native [Clack 0.10.0](https://github.com/michael-berardi/clack) implementation of **Carl `1.0.32`**: a single compiled binary (`~1 MB`) with zero Node.js runtime, strict contract verification (`clack verify --strict`), and the embedded framework-free Carl Web App PWA.

Like Carl itself, it is **private, free, and neutral**: zero hardcoded model or provider defaults, zero private names, and zero telemetry.

## Build, Verify, and Test

```sh
python3 scripts/sync-portal-assets.py   # sync embedded Web App PWA from src/portal/static/
clack verify --strict .                 # 372 proved, 975 runtime checked, 0 unproved, 0 unsafe
clack test .                            # 45 native unit tests
clack build --release -o clack/build/carl .
bash clack/tests/test_carl_clack.sh     # end-to-end, security, neutrality & benchmark checks
```

The end-to-end suite also drives a real Gauss with a fake model when `gauss` on `PATH`, or the one named by `CARL_TEST_GAUSS`, has `--tool-gate`. Otherwise it says that this part was skipped.

## Modules

- `src/main.cl` — CLI dispatch (`gateway`, `init`, `setup`, `doctor`, `status`, `ask`, `prompt`, `policy`, `send`, `schedules`, `reflect`, `post`, `login`, `logout`, `app`, `update`)
- `src/gateway.cl` — multi-threaded HTTP/1.1 server, constant-time Bearer auth, `/health`, `/v1/*`, `/carl/*`, public PWA routing
- `src/portal.cl` + `src/portal_assets.cl` — embedded Web App PWA (`index.html`, `app.css`, `app.js`, `icon.svg`, `manifest.webmanifest`, `sw.js`) and `/carl/*` Portal API
- `src/conversations.cl` — `~/.carl/sessions/` transcript storage compatible with existing Carl homes
- `src/schedules.cl` — `~/.carl/schedules.json` (`{"jobs":[...]}`) scheduler, interval parser, and waste audit
- `src/psyche.cl` — `self.md`, `persona.md`, `integrated.md`, `shadow.jsonl`, `decisions.jsonl`, and reflection
- `src/shell.cl` — splits a command line into the commands that will really run
- `src/rx.cl` — regular expressions for the operator's guard rules
- `src/policy.cl` + `src/approvals.cl` — contract-verified policy classifier and single-use SHA-256 approval tokens
- `src/sandbox.cl` — macOS Seatbelt profile protecting `~/.carl`, `~/.ssh`, `~/.aws`, `~/.gnupg`, and Keychain
- `src/telegram.cl` + `src/channels.cl` — Telegram Bot API long polling with inline tap-to-approve cards, plus Slack and Discord delivery
- `src/gate.cl` — judges every command of the agent before Gauss runs it, and carries questions and answers between Gauss and the conversation
- `src/runner.cl` — neutral native Gauss runner; starts only a Gauss that has `--tool-gate`
- `src/config.cl`, `src/update.cl`, `src/post.cl`, `src/util.cl` — config, structured logs, self-updater, drafts, and helpers
