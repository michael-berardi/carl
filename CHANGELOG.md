# Changelog

Releases are tagged `v<version>`; each entry says what changed for an operator.

## 1.2.18 — 2027-01-02

- Rebuilt the macOS arm64 and static Linux arm64/x86_64 release binaries on Clack 0.12.0. End-to-end tests verified with Gauss 2.3.21.

## 1.2.17 — 2027-01-02

- Rebuilt the macOS arm64 and static Linux arm64/x86_64 release binaries on Clack 0.11.0. End-to-end tests verified with Gauss 2.3.20.

## 1.2.16 — 2027-01-02

- Bound automatic fast retries (default `maxRetries: 5`, or `CARL_SCHED_MAX_RETRIES`) so persistently failing schedules escalate cleanly to `failed` (`retrying: false`) instead of remaining stuck in `retrying` indefinitely while continuing hourly/scheduled recovery checks.
- Stop keeping `retrying: true` across `deferUnless` deferrals (and self-heal pre-existing stuck `retrying` flags on startup), and let explicit manual runs (`carl schedules run` and `/api/jobs/:id/run`) bypass `deferUnless` so operators and repair hooks can immediately verify and clear recovery state.

## 1.2.15 — 2027-01-01

- Automatically retry failed enabled schedules on bounded backoff (1m, 2m, 5m, 10m, then every 15m, capped at the normal interval) until they succeed and resume their normal schedule, recover pre-existing failed schedules into retry mode on gateway startup, expose `retrying` / `retry_at` / `retrying_since` / `last_triage_at` on `/api/jobs` (and camelCase equivalents on `/carl/schedules`), log failures to `logs/schedule-errors.log`, suppress chat spam on the first two transient retries, support an optional `hooks["schedule-failure"]` self-triage hook, and add `carl schedules run|pause|resume`.

## 1.2.14 — 2027-01-01

- Rename gateway API helpers, `carl_home` state field, `carl.canonical-intake.v1` intake contract, and `carl.jsonl` (`writer: "carl"`) message log records to use Carl naming exclusively with zero legacy references.

## 1.2.13 — 2027-01-01

- Dispatch due scheduled jobs asynchronously onto the gateway schedule worker pool (`CARL_SCHED_QUEUE`, default 16 workers via `CARL_SCHED_WORKERS`) so a long-running schedule never blocks `tick_loop` or stalls other due jobs, and clear stale `deferRetryAt` timestamps once a deferred job completes.

## 1.2.12 — 2027-01-01

- Rebuilt the macOS arm64 and static Linux arm64/x86_64 release binaries on Clack 0.10.13 (fixing borrowed-view use-after-free in `splitn`/`rsplitn` and view-returning calls). The end-to-end tests pass with Gauss 2.3.18.

## 1.2.11 — 2026-12-31

- Hardened scheduled-job concurrency and persistence: exclusive mutex-guarded running claims and ownership-checked clears, fresh per-job reload in `tick_due`, outcome-only merges preserving concurrent edits, and asynchronous background dispatch for `POST /api/jobs/:id/run` and `POST /carl/schedules/:id/run`.

## 1.2.10 — 2026-12-31

- Track actively running scheduled jobs in real time (`running-schedules/<id>.json`, swept on startup), report active schedule count in `/carl/status` `activeRuns`, and serve the gateway `{"jobs":[...]}` schema with ISO timestamps and live `state: "running"` / `last_status: "running"` on `GET /api/jobs` and `POST /api/jobs/:id/:action` so UltraTerm's UltraBot panel shows running scheduled jobs immediately.

## 1.2.9 — 2026-12-29

- Rebuilt the macOS arm64 and static Linux arm64/x86_64 release binaries on Clack 0.10.12. The end-to-end tests pass with Gauss 2.3.17.

## 1.2.8 — 2026-12-29

- Rebuilt the macOS arm64 and static Linux arm64/x86_64 release binaries on Clack 0.10.11. The end-to-end tests pass with Gauss 2.3.15.

## 1.2.7 — 2026-12-28

- Rebuilt the macOS arm64 and static Linux arm64/x86_64 release binaries on Clack 0.10.10. The end-to-end tests pass with Gauss 2.3.11.

## 1.2.6 — 2026-12-28

- Telegram turns now persist to `~/.carl/sessions/<sanitized>/transcript.json` (preserving legacy object-wrapped transcripts, with `/new` and `/compact` resetting the active transcript) and the loopback gateway now serves gateway `GET /api/sessions`, `GET /api/sessions/:id/messages`, `GET /api/intake/capabilities`, and durable idempotent `POST /api/sessions/:id/intake`.

## 1.2.5 — 2026-12-28

- Rebuilt macOS arm64 and static Linux arm64/x86_64 release binaries on Clack 0.10.7.

## 1.2.4 — 2026-12-27

- Telegram `getUpdates` long-polling now sets an explicit 10s connect timeout, verifies a single transient long-poll timeout with an immediate non-blocking (`timeout=0`) probe before reporting `retrying`, and keeps recovery probes non-blocking while disconnected so status flips back to `connected` immediately instead of stalling for 25s.

## 1.2.3 — 2026-12-26

- The agent is told to write each `carl mcp-call` as one plain command. A path held in a variable needed approval, so unattended hooks stopped at their first call.

## 1.2.2 — 2026-12-26

- `carl mcp-call <server>/<tool>` lets the agent of a turn use a server named in `trustedMcp`. Carl starts the server as its own child and runs only tools that `guard.allowTools` covers (`guard.operatorTools` too while you are in the chat). Native Gauss has no MCP of its own, so hooks and schedules had lost these tools.
- The compatibility state file names the program that is running, also after an update moved the `current` link.

## 1.2.1 — 2026-12-26

- `carl send -t telegram:<chat> --json` now returns structured delivery receipts (`success`, `ok`, `platform`, `chat_id`, `message_id`, `message_ids`), chunks messages over 4,000 bytes, fails closed when Telegram returns no positive `message_id`, and appends `v:1` delivery records (with sanitized `ULTRABOT_LOG_*` provenance, flattened button labels, and secret masking) to `carl.jsonl` whenever compatibility mode, `ULTRABOT_LOG_SOURCE`, or `CARL_MESSAGE_LOG_DIR` is configured.

## 1.2.0 — 2026-12-26

- Native Clack parity for multi-agent supervision (`agents`), config-driven Telegram (`allowFrom`, `homeChat`, `groups` + member archive, voice transcription via local audio control binary), inbound webhooks (`POST /v1/hooks/<name>` with Bearer or HMAC-SHA256 verification and deduplication), feedback feed polling (`builtin: "feedback"`), external work/stop command execution, 5-field cron schedules with `deferUnless`/`skipUnless`/`onlyIfOutput`/`unsandboxed` and lossless field preservation, and optional host-compatibility state heartbeats and decision callbacks.

## 1.1.0 (2026-12-26)

- Carl is now one native program written in Clack 0.10.0. The Node.js gateway (`carl.tar.gz`) is removed and no longer released.
- Removed with the gateway: Slack and Discord conversations (sending stays), group rules and archive, voice notes and attachments, MCP servers and extensions, fallback models, social posting to a platform, cron-style schedules, webhooks that run the agent, the daily update check and automatic installs.
- A gateway installation cannot update itself to this release. Stop it and run the install command; settings in `~/.carl` stay. Rewrite cron schedules as intervals (`every 30m`), because a cron expression is read as one hour.
- Releases have Linux builds for arm64 and x86_64.

## 1.0.32 (2026-12-25)

- Rebuilt on Clack 0.10.0. The commands work as before.
- Align `gauss-harness` dependency with **Gauss v2.1.40**.

## 1.0.31 (2026-12-25)

- Align `gauss-harness` dependency with **Gauss v2.1.38** (native Gauss: Antigravity ACP MCP tool guide, run-level USAP defaults and tilde path expansion, `usap_hub` help/aliases and `usap_subagents` shorthand, and ACP `configOptions` refresh after model switch).

## 1.0.30 (2026-12-25)

- Rebuilt on Clack 0.9.0. The commands work as before.
- Align `gauss-harness` dependency with **Gauss v2.1.37** (native Gauss rebuilt on Clack 0.9.0; the Node package is unchanged).

## 1.0.29 (2026-12-25)

- Align `gauss-harness` dependency with **Gauss v2.1.36** (native Gauss: a crashed command or a full disk no longer prints the command over the screen; the Node package is unchanged).

## 1.0.28 (2026-12-24)

- Align `gauss-harness` dependency with **Gauss v2.1.35** (finish-guard confirmation/limit-reset wording and session timestamp sorting in the Node package; worker lifecycle and feeder fixes in native Gauss).

## 1.0.27 (2026-12-24)

- Schedules can now set `"deferUnless": {"command": "...", "retryMinutes": 20, "unsandboxed": false}` to defer starting (across ticks, restart resumes, retries, and non-forced runs) whenever a pre-flight gate command exits non-zero, leaving status and failure streaks untouched. Forced portal runs bypass it.
- Command schedules that exit `75` (`EX_TEMPFAIL`) mid-run are treated as clean deferrals (recorded without failure, alert, or waste finding) and postponed by `retryMinutes` (or the next cron slot if sooner).
- `"adaptiveQuiet"` metadata in `schedules.json` is recognized without unknown-field warnings, and `schedule started` logs now record the run source (`tick`, `resume`, `defer-retry`, `manual`, `portal`, `compat`, `tool`).

## 1.0.26 (2026-12-24)

- A command schedule you run outside the sandbox (`"unsandboxed": true`) uses your own npm, pip and other caches. It was handed the agent's, and a deploy script that refuses inherited npm settings failed every time it ran from a schedule.
- A failed schedule is reported once. Its automatic retries write to you again only when the cause is different, and one line says when a retry worked.

## 1.0.25 (2026-12-24)

- Align `gauss-harness` dependency with **Gauss v2.1.34**, which changes the native Gauss program only. Carl's behavior is the same.

## 1.0.24 (2026-12-23)

- Align `gauss-harness` dependency with **Gauss v2.1.33**, which keeps the keyboard in Gauss's own terminal window after a command took it. Carl's behavior is the same.

## 1.0.23 (2026-12-23)

- Align `gauss-harness` dependency with **Gauss v2.1.32**. A task marked blocked because a quota or a rate limit ends at a stated time no longer draws reminders, in Carl itself and, once your installed Gauss is updated too, in turns that run on the native binary.

## 1.0.22 (2026-12-23)

- Align `gauss-harness` dependency with **Gauss v2.1.31**. Update your installed Gauss too, and turns that run on the native binary gain this: a turn limit you set holds on a Claude login and keeps what was said, and a model that leaves its task list as it is gets three reminders, not one after another until the turn limit.

## 1.0.21 (2026-12-23)

- Align `gauss-harness` dependency with **Gauss v2.1.30**. Update your installed Gauss too, and turns that run on the native binary gain this: with Antigravity, a break of Google's service no longer costs the work done so far and its error text is no longer taken for an answer; with a Claude login, a command of more than five minutes reaches the model.

## 1.0.20 (2026-12-23)

- Align `gauss-harness` dependency with **Gauss v2.1.29**, which fixes repeated lines in Gauss's own terminal window. Carl's behavior is the same.
- Built with Clack 0.6.2.

## 1.0.19 (2026-12-23)

- Align `gauss-harness` dependency with **Gauss v2.1.27**. Update your installed Gauss too, and the native binary gains this with a Claude login: a login that another program is renewing at that moment is tried once more instead of ending the turn.
- Built with Clack 0.6.1.

## 1.0.18 (2026-12-23)

- **Claude Sonnet 5.6 and Claude Opus 5.6** can be chosen with a Claude login.
- Sonnet 5.5, Sonnet 5, Opus 5.5, Opus 5 and Fable 5.1 are no longer offered. A `carl.json` or schedule that still names one keeps working: Carl uses the current model of the same line and logs one line naming both.
- The UltraTerm model picker uses Sonnet 5.6, and still accepts the older choice from an UltraTerm that has not been updated.

## 1.0.17 (2026-12-22)

- Align `gauss-harness` dependency with **Gauss v2.1.26**. Update your installed Gauss too, and the native binary gains this with a Claude login: when the login is at its limit, the next one takes over and the work goes on; paid usage credits are never used unless you allow them.
- The README is short and plain.

## 1.0.16 (2026-12-22)

- **The Node.js gateway updates again**: releases 1.0.0 to 1.0.15 did not include the file it downloads, `carl.tar.gz`, so `carl update` and automatic updates stopped with `SHA256SUMS of v1.0.15 has no carl.tar.gz entry` and the gateway stayed on 0.30. The file is back, and a release cannot be built without it. A 0.30 gateway updates straight to this release.
- **`carl status` sees a running Node.js gateway**: the native binary called it stopped, because that gateway wants its API key for every request. Another program on that port no longer counts as the gateway.
- **The install command leaves a Node.js gateway running**: it moved the gateway's own link to the native binary, and the gateway did not start again after its next stop. Now only the `carl` command changes, and the gateway keeps its link and its updates.
- The README and the updates page say what only the Node.js gateway does.
- Built with Clack 0.5.3.
- Align `gauss-harness` dependency with **Gauss v2.1.25**.

## 1.0.15 (2026-12-22)

- **`carl update` works again**: in the native binary it failed with `HTTP 0`, because the request was put together wrongly and never left the machine. The same went for **Check now** in the web app. Releases 1.0.0 to 1.0.14 cannot update themselves: run the install command from the README once.
- **Slack and Discord messages arrive**: `carl send -t slack:..` and `discord:..` failed for the same reason, with a bot token and with a webhook.
- **An update never costs you the working copy**: the new one must start before it takes the old one's place, and a full disk no longer leaves a broken copy for `carl update --rollback`. A copy that does not start is not brought back. An update that you stop before the new copy is in place, or a new copy that hangs, replaces nothing and leaves no files, and the same update once more keeps the older copy for a rollback.
- **An error names its cause**: the network error, what GitHub, Slack or Discord answered, or the HTTP status.
- Align `gauss-harness` dependency with **Gauss v2.1.24** (an update keeps the version it replaces; a file named `gauss` in the project never runs in its place).
- The tests now run updates, a changed download, rollback, Slack and Discord against local servers.
- The README and the updates page say what the native binary does: it asks GitHub only when you ask it to.

## 1.0.14 (2026-12-22)

- **Approving a draft post works with Retex 1.12**: Retex now needs `--vault` on every command, so `carl post approve` failed with `--vault PATH is required` on a machine that has Retex installed.
- **The install command works again**: releases 1.0.6 to 1.0.13 did not include `install.sh` and the file it downloads, so the command in the README returned a 404. This release has every file, and the installer tests now cover the native installer instead of the old Node.js one.
- **The agent asks before it does something risky**: since 1.0.0 the native binary judged only commands you sent with `/run`. Commands the agent ran on its own, `rm -rf` included, ran without a question, although the README promised one. Now every shell command of the agent is judged before it runs. Ordinary work runs at once: reading, builds, tests, writing files, `git commit`. Risky commands, such as a recursive delete, `git push`, a deploy or reading a credential file, show you the exact command with **Run once** and **Deny** in Telegram or the web app. The worst ones, such as wiping your home folder (also with `find ~ -delete`), sending a credential file to the network, `sudo` or a force-push to `main`, are refused. If you do not answer in 5 minutes, or Carl cannot ask, a risky command does not run.
- **This needs a Gauss with `--tool-gate`**: Carl does not start an older one, and `carl doctor` says so. Update Gauss first.
- **Prompt schedules, the API and `carl ask` refuse risky commands**, because nobody can be asked there. Ordinary commands still run.
- **Telegram stays responsive during a turn**: Carl did not read new messages or taps until the agent had finished. A chat that waits for your answer no longer holds up another chat.
- **The native binary reads your own rules**: `guard.hardline` and `guard.dangerous` in `carl.json` now work there too. With `"guard": {"mode": "strict"}` only a fixed list of read-only commands runs and everything else asks. If `guard` has a mistake in it, every command asks and `carl doctor` names the mistake.
- **The guard sees through disguises**: quotes and backslashes inside a word, brackets, variables, `env`, `xargs`, `find -exec`, `ssh` and similar are taken apart, and what would really run is judged. Mentioning a dangerous command is not running it, so `grep "rm -rf /" README.md` runs. Your own rules are matched against what would really run too. Where bash and zsh could read a text in different ways, every reading is judged and the strictest verdict counts; a test compares the guard with the real shells.
- **The guard knows an output option in every form**: `curl -sLo FILE`, `wget -qP DIR`, `sort -uo FILE`, `unzip -dDIR` and `--output-dir=DIR` count as writing there, as `-o FILE` always did. The same reader serves every program that has such an option. An archive unpacked with no folder named writes into the current folder, and a copy from a bucket (`aws s3 cp`, `gsutil`, `rclone`) or a `sqlite3` `.backup` writes where it says.
- **More ways to give credentials away are refused**: an environment dump with options (`printenv -0`, `declare -x`) sent to the network, a credential folder handed out by `python3 -m http.server`, and a credential file named in the options that `curl -K -` reads. `git diff --no-index`, `git hash-object`, `git grep --no-index` and `sqlite3` ask before they read one, and so does `git diff` of two paths outside the project.
- **What Carl does not know asks first**: a command that names Carl's own files, a raw disk or a credential file in a way Carl does not know to be harmless now asks before it runs, whatever the program is called. `curl` with options from a file or a pipe that Carl cannot read asks too.
- **A program named by an option is judged like a command**: `ssh -o 'ProxyCommand ..'`, `rsync -e`, `mosh --ssh`, `tar -I`, `rg --pre`, `sort --compress-program` and `bat --pager`. So is a shell started in a container (`docker run .. sh -c '..'`), but only what is catastrophic is stopped there.
- **Fewer false alarms**: only an upload counts as sending a file, so `gh search code ".env"` runs. Only an address of this machine counts as Carl's own, so `/v1/approvals` of another service is an ordinary request. `.env.example` is not a credential file. Neither `zip -x .env` nor `git rm --cached .env` nor a `--kubeconfig` for `helm` counts as reading one.
- **The guard always answers soon**: a line with many commands and a quote that is not closed could keep it busy without end in sight. The work for one command now has a limit, and a command that reaches it asks.
- **`/stop` in the web app stops the turn**, together with the commands it started. It used to answer `stopped: false` while the turn ran on.
- **A turn cut off by a crash is cleaned up at the next start**: its agent is ended and its open question is withdrawn.
- **`carl post approve` works in the native binary**: it failed with `chat_id must be an integer` and still reported success. An approval now holds for the exact text you approved.
- **Gauss and the agent's commands no longer see Carl's secrets**: the API token (also under a name you chose with `api.keyEnv`), channel tokens and approval secret were in their environment.
- **The safety page says what the native binary does**: it also claimed that the macOS sandbox holds the agent. It covers `/run`, approved API commands and command schedules, not the agent's own commands.
- **The Node.js gateway waits for the network at the start**: after a reboot it exited when Telegram or Slack could not be reached yet. Now it stays up, says that it is waiting, and connects when they answer. A bad token still stops it at once, also when Telegram's answer is no JSON, and Slack is not asked again after it has refused the account. (The native binary never exited there.)
- Align `gauss-harness` dependency with **Gauss v2.1.23** (`--tool-gate`, tool calls longer than 60 seconds with Claude Code, long thinking no longer ends a turn, the prompt cache is reused, attached images reach Claude Code, models you block in the settings of Gauss never start).

## 1.0.13

- Align `gauss-harness` dependency with **Gauss v2.1.17** (detach `bash` stdin from parent TTY, smart 60/40 head+tail truncation, actionable timeout hints & `timeout_s` schema, and TUI failure recovery parity).
- Detach stdin (`</dev/null`) and fix `-1` timeout error detection in native Clack `sandbox::run_command`.

## 1.0.12

- Rebuilt on Clack v0.5.1 (`MACOSX_DEPLOYMENT_TARGET=14.0`, Developer ID signed) and aligned with Gauss v2.1.16.

## 1.0.11 (2026-12-21)

- Rebuilt on Clack v0.5.1 and aligned with Gauss v2.1.15 (MIR/C11 soundness hardening, O(1) SipHash-2-4 maps, per-block verifier join widening).

## 1.0.10

- Align `gauss-harness` dependency with **Gauss v2.1.14** (orphan USAP worker auto-exit, instant Escape cancel on AGY `usap_hub wait`, actionable USAP `max-turns`/multi-line/`tasksJson` diagnostics, and split-ESC reassembly).
- Skip same-day false schedule overlap alerts after a cron reschedule (`schedule-waste`).

## 1.0.9

- Align `gauss-harness` dependency with **Gauss v2.1.13** (click-to-expand thinking/TODO/USAP, unfocused cursor hide, AGY `load_tools`, USAP stderr isolation & macOS `setpgid` fix).

## 1.0.8

- Align `gauss-harness` dependency with **Gauss v2.1.11** (lossy UTF-8 sanitization for binary bash output & fail-safe tool batching).

## 1.0.7

- Align `gauss-harness` dependency with **Gauss v2.1.10** (unbracketed paste burst condensation, multi-row wrapped composer, DECSET 2004 replay, macOS/tmux hold-delete timing).

## 1.0.6

- Align `gauss-harness` dependency with **Gauss v2.1.9** (condensed bracketed paste chips `[paste #N +L lines / C chars]` and 1.3s hold-delete clear).

## 1.0.5 (2026-12-20)

- **Gauss v2.1.8 alignment**: updated `gauss-harness` pin and SHA-512 lockfile integrity to Gauss `v2.1.8` (GFM Markdown table rendering with rounded borders, proportional wrapping, streaming buffer, narrow-pane card fallback, and live SIGWINCH resize reflow).
- Verified with `clack verify --strict` (186 proved / 0 unproved), 22/22 Clack unit tests, 172/172 integration checks, and Developer ID code signing.

## 1.0.4 (2026-12-20)

- **Gauss v2.1.7 alignment**: updated `gauss-harness` pin and SHA-512 lockfile integrity to Gauss `v2.1.7` (contract-verified USAP DAG `dependsOn` wave scheduling, symlink-aware disjoint `ownedPaths` enforcement, and UltraPlan phased `todo` parity).
- Verified with `clack verify --strict` (186 proved / 0 unproved), 22/22 Clack unit tests, 172/172 full integration checks, and Developer ID code signing.

## 1.0.3 (2026-12-20)

- **Gauss v2.1.2 alignment**: updated `gauss-harness` pin and lockfile integrity to Gauss `v2.1.2` (live working composer, Escape cancel, semantic resize replay, AGY usage & cost telemetry).
- **Packaging & updater consistency**: synchronized root `clack.toml` and `clack/clack.toml` versions (`1.0.3`), aligned `clack/src/update.cl` `x86_64` slug with `scripts/build-release.sh`, and updated `scripts/ultrabot-gateway.sh` to support both native `current/carl` and Node `current/bin/carl` entrypoints.

## 1.0.2 (2026-12-20)

- **Update bundled Gauss harness to `v2.1.1`**: picks up fresh-session `GAUSS_TRANSCRIPT` isolation, resize-safe TUI redraw & 1-line collapsed completed TODOs, live mid-turn steering queue, and UltraTerm UI Mode JSONL transcript support (`196 proved / 0 unproved` contracts).

## 1.0.1 (2026-12-20)

- **Update bundled Gauss harness to `v2.1.0`**: tracks Gauss `2.1.0` (Node-identical native Clack TUI, full CLI & `~/.config/gauss/config.json` parity, `182 proved / 0 unproved` contracts, `3.4 ms` startup).
- **Clean README**: removed the outdated static banner artwork (`docs/assets/banner.png`).

## 1.0.0 (2026-12-20)

- **Native Clack binary (`carl` 1.0.0) — zero Node.js runtime.** Carl now ships as a single compiled, contract-verified native executable built on [Clack 0.4.1](https://github.com/michael-berardi/clack) (`186` proved / `151` runtime-checked / `0` unproved contracts, `0` unsafe blocks). Binary size drops from `41.7 MB` (Node runtime) to `~600 KB` (`68x` smaller), cold startup drops from `~88–148 ms` to `~3.7–6.8 ms` (`22–24x` faster), and peak RSS drops from `~61 MB` to `~6 MB` (`10x` lower).
- **Pixel-identical embedded Web App PWA (`/`, `/carl/*`).** The complete framework-free Carl Web App (Login, Chat with conversations & SSE streaming, Schedules, Psyche, Status, Updates, Logs, dark/light themes, mobile layout, SVG icon, manifest, and service worker) is compiled directly into the binary with `ETag`/`304` caching and full `/carl/*` API parity, verified pixel-for-pixel in headless Chromium.
- **Seamless `~/.carl` compatibility.** Reads and writes existing `~/.carl/carl.json`, `~/.carl/schedules.json` (`{"jobs":[...]}`), `~/.carl/psyche/` (`self.md`, `persona.md`, `integrated.md`, `shadow.jsonl`, `decisions.jsonl`), `~/.carl/sessions/`, and `~/.carl/logs/carl.log` with zero migration required.
- **Zero-Node installer & signed macOS ARM64 release.** `install.sh` verifies SHA-256 against `SHA256SUMS`, installs atomically into `~/.carl/app/release-1.0.0/`, and links `~/.local/bin/carl` without installing or requiring Node.js.
- **Strict neutrality & security preserved.** Zero built-in model/provider defaults, zero telemetry, macOS Seatbelt sandbox, constant-time bearer auth, strict Telegram allowlist, and atomic single-use SHA-256 approval tokens.

## 0.30.17 (2026-12-19)

- **Update `gauss-harness` to Gauss 1.0.0**: Antigravity ACP failure status banners (including after thinking/token usage, multiline, and trailing banners) are now buffered before `onDelta` and rejected cleanly with structured HTTP status so they never stream unredacted or block Carl fallback routing; ACP history replay preserves the original operator goal, constraints, and atomic tool groups within budget; premature upstream EOF gets bounded pre-output retry (standing aside whenever Carl's `onProviderError` handles fallback); USAP workers retain partial progress on terminal failures; in-memory `persistSession: false` agents omit nonexistent `$GAUSS_TRANSCRIPT` references and strip inherited env vars; bash byte caps and large-spill reporting are strict across all paths; Finish Guard, session GC, and TUI rendering hardened.

## 0.30.16 (2026-12-19)

- **Telegram logs identify the affected bot.** Shared gateway logs now show the agent and, once connected, the bot username. Poll failures report the attempt, error code, poll duration and retry delay. Recovery reports the failure count, poll duration and time since the first failure, without exposing request URLs or message bodies.
- **Telegram reconnects faster after a brief drop.** A reset before sending or a connection timeout gets one retry after 250–500 ms. After any failed poll, Carl checks for recovery with a one-second poll, then resumes normal 50-second polling on success. A single drop still does not show as an outage, and repeated failures still back off.

## 0.30.15 (2026-12-19)

- **Update `gauss-harness` to Gauss 0.11.12**: rejects truncated OpenAI tool calls before execution, preserves completed tool results across rejected transcript edit rollbacks, guards overlapping turns on one agent, caps bash output spills (32 MiB default) and avoids writing tiny files for short commands, adds safe background cleanup of old inactive session `out/` folders and stale temp dirs (preserving in-memory `persistSession: false` mode), writes `todo.json` atomically, improves USAP/provider process lifecycle and cache locking, and speeds up incremental TUI rendering.

## 0.30.14 (2026-12-18)

- **Update `gauss-harness` to Gauss 0.11.11**: Gauss updates now install while Gauss sessions are open: each release has its own directory, and open sessions keep running theirs. Background jobs started by bash commands are stopped when the Gauss CLI exits; Carl's agents keep theirs, because `reapBackgroundJobs` is off by default for library hosts. Interactive Gauss sessions no longer stop at 500 steps unless a cap is set, and `usap_hub` status before any dispatch is not an error.

## 0.30.13 (2026-12-18)

- **Update `gauss-harness` to Gauss 0.11.10**: fixes from an audit of 48 hours of Gauss sessions.
  - OpenAI models now work on the Codex sign-in Steak Pi keeps when there is no API key or ChatGPT sign-in (USAP dispatches to GPT models had all failed with "API key missing"). Each session stays on the credential kind it started on.
  - A lost connection before any output is retried for about ten minutes instead of ending the turn. Carl's own `onProviderError` routing keeps deciding when it is set.
  - The bash tool gets a UTF-8 character locale when none is set.
  - `todo` accepts TodoWrite-shaped input.
  - USAP gets single-task dispatch, more hub aliases, `wait` timeouts in milliseconds, and a wrap-up summary when a worker runs out of turns (default budget 48 turns).
  - Claude Code runs one request at a time per provider, and account moves never fall back to a login the router did not choose.
  - `gauss doctor` reports routed Claude logins and OpenAI sign-ins.
- **Scheduled runs no longer show a sticky "retrying" status (`src/scheduler.ts`, `src/compat/ultraterm.ts`).** A manual run clears stale failure and retry counters. `retrying` and `failure_streak` show on a running schedule only while an automatic retry is active (within 10 minutes) or a failed schedule is waiting in error or lock backoff.

## 0.30.12 (2026-12-17)

- **Update `gauss-harness` to Gauss 0.11.9** — adds `action: "help"` to `usap_subagents` and `usap_hub`, adds common hub action aliases (`stop`/`abort`/`kill`, `ls`/`runs`, `get`/`inspect`/`check`/`poll`, `await`/`join`) and empty-run status messaging, fixes misleading `provider/model` schema hints, strips redundant same-provider model prefixes (preserving gateway opacity and explicit cross-provider routing) with preserved routing hints on cross-provider slash-model failures, fixes TUI labels for invalid `usap_subagents` actions, and surfaces `/login` (`gauss login`) in OpenAI Responses missing-auth errors.

## 0.30.11 (2026-12-16)

- **Update `gauss-harness` to Gauss 0.11.8** — deduplicates redundant matching leading phase numbers in the TODO panel and text output, scopes `usap_subagents` burst recovery by normalized dispatch goal (and hub action/runId), displays `invalid tasksJson` without duplicating the tool prefix in TUI errors, unwraps leading `cd`/setup prefixes in USAP active tool hints, surfaces live `currentTool` in `usap_hub` status/wait headers, adds redacted error snippets for invalid `tasksJson`, documents `SUPPORTED_PROVIDERS` in the `usap_subagents` schema, and warns bounded workers ahead of `maxTurns`.

## 0.30.8 (2026-12-16)

- **Update `gauss-harness` to Gauss 0.11.7** — adds boxed pinned USAP Subagents TUI panel with `Ctrl+G` toggle, `openai-codex` provider alias, and paginated single-worker `usap_hub` retrieval; fixes USAP worker truthfulness (`maxTurnsReached` and truncated stop reasons), UTF-8 byte-bounded summaries, quote-aware telemetry redaction, cross-provider gateway isolation, MCP catalog hash/rollback tracking, ACP RPC close/steering clamping, ID-only `todo init`, Finish Guard false positives, lazy interactive session persistence, and TUI physical viewport hit-testing.

## 0.30.7 (2026-12-16)

- **A Telegram send that never left the machine is retried, not held as an unknown delivery (`src/channels/telegram-api.ts`, `src/channels/telegram.ts`, `src/gateway.ts`).** Node's fetch reports only `fetch failed`; a TLS handshake drop or reset (which surfaces as `ECONNRESET`), or a connect-syscall timeout, was not recognized as provably unsent, so a reply was held for reconciliation instead of retried and was dropped after 24 h. The request lifecycle now tells whether HTTP headers were ever written: failures strictly before that point are plain failures, retried within the bounded budget and then by the outbox with backoff, while a failure after headers stays unknown and keeps its underlying cause in the error reason. A multi-chunk send also records the chunks Telegram accepted, so a retry queues only the remaining chunks instead of reposting delivered ones.

## 0.30.6 (2026-12-15)

- **Detailed scheduled job failure logging and cause reporting.** Command schedules now capture `stdout` and `stderr` separately, decode POSIX signal exit codes (e.g. `exit 143 (SIGTERM)`), preserve the final error line in multi-line tracebacks, retain captured output on timeout, and always guarantee a non-empty cause when a schedule fails. Every failed schedule run or delivery is now logged with full context (`exitCode`, `signal`, `durationMs`, `failureStreak`, `stderr`, `stdout`, stack trace) to `CARL_HOME/logs/schedule-errors.log`, structured `carl.log` events, and `state/schedule-runs.jsonl`, and surfaces `last_error`, `last_delivery_error`, and real `failure_streak` to the UltraTerm compatibility API.

## 0.30.5 (2026-12-15)

- **Update `gauss-harness` to Gauss 0.11.6** — hardens `scripts/install.sh` session/writer locking, ownership, and downgrade safety; adds durable automatic-update busy deferral with serialized cache merging and single-winner retry on final session close; fixes `todo` shorthand op keys, flat itemless phases, and strict 1-based bulk validation; persists redacted `lastError` records in `meta.json` and structured tool outcomes through compaction; and returns HTTP 202 for id-less MCP JSON-RPC notifications.

## 0.30.4 (2026-12-14)

- **Update `gauss-harness` to Gauss 0.11.5** — fixes `todo` numeric step/ID/dotted targeting and MCP schema hints in `load_tools`, guarantees `todo`/lazy tools and todo finish-guard prompts are never injected in headless/piped runs (interactive TTY head only), and polishes narrow-pane TUI Todo panel rendering and retried `todo` burst recovery.

## 0.30.3 (2026-12-14)

- **Update `gauss-harness` to Gauss 0.11.4** — includes USAP task validation, JSON fallback, ACP tool-deadline auto-detach, and resilient `todo` op aliases (0.11.3), plus Antigravity ACP between-turn dynamic tool sync, clean MCP client notification/`prompts/list`/`resources/read` handling, idempotent repeat `load_tools`, bounded single-retry recovery for stale 404 ACP conversation entities, and tolerant `todo`/`usap_subagents` input normalization (0.11.4).

## 0.30.2 (2026-12-14)

- **Automatic health-gated retry for failed schedules.** When a non-post, non-builtin schedule fails (`lastStatus = "error"`), Carl now queues up to 2 bounded automatic recovery retries (5m / 10m backoff, or 30s after startup recovery) gated on gateway and UltraBot health (`isHealthyForScheduleRetry`). While unhealthy, retries defer without burning attempts and wake immediately once a healthy state is established (`onHealthy()`).

## 0.30.1 (2026-12-14)

- **Update `gauss-harness` to Gauss 0.11.2** — includes Antigravity ACP 170 s bash deadline guidance and clean MCP `resources/list` handling (0.11.0), raw terminal mouse/CSI sequence stripping before readline so clicks never leak into the composer (0.11.1), and the rounded-box pinned Plan panel overhaul with composer spacing, accurate hit-testing, and todo state-machine parity (0.11.2).

## 0.30.0 (2026-12-14)

- **Update `gauss-harness` to Gauss 0.10.0** — brings zero-cost lazy Plan/Todo and USAP parallel subagents for Gauss interactive TUI (headless/programmatic Carl stays pure with zero extra tools), TUI click-to-expand tool steps and collapsible pinned Plan panel, and dynamic MCP `notifications/tools/list_changed` on Antigravity ACP.

## 0.29.14 (2026-12-13)

- **Update `gauss-harness` to Gauss 0.9.1** — fixes Antigravity ACP 10 KiB MCP output spill / double-truncation (caps non-error tool output to 9,800 UTF-8 bytes), adds native Antigravity ACP image delivery via `session/prompt`, MCP `tools/call`, and edited `$GAUSS_TRANSCRIPT` without resetting sessions, advertises the 170 s `bash` `timeout_s` ceiling in the tool schema, and fixes parallel `tool_use` coalescing across interleaved usage events.

## 0.29.13 (2026-12-13)

- **Update `gauss-harness` to Gauss 0.9.0** — brings built-in UltraCompress deterministic compaction, lossless recall, automatic topic-shift auto-compress (V6.1 tuned defaults), live Antigravity ACP prompt cache percentage, 1.3 s hold-delete input clear, and `/new` / `/clear` / `/compact` slash-command fixes.

## 0.29.12 (2026-12-13)

- **Pause and resume scheduled jobs across updates (`src/scheduler.ts`, `src/update.ts`, `src/cli-main.ts`, `src/gateway.ts`).** Resumable scheduled jobs (command and non-post built-in schedules) no longer delay updates until completion: updates now pause them cleanly with their `stopGraceSeconds`, restart onto the new release, and automatically resume them on startup without spending `maxResumes`. Checkpointed command jobs that trap `SIGTERM` and exit 0 during a planned stop are now preserved as `interrupted` so they resume reliably instead of waiting for their next cron slot. Active chat turns and non-resumable scheduled posts still hold restarts.
- **Pre-stripped `dist/main.js` process matching and live schedule visibility (`src/update.ts`, `src/gateway.ts`, `src/cli-main.ts`).** `signalGateway`, `isCarl`, and `carl app --install` now match both `dist/main.js` and `src/main.ts`, and `health()`/`status.json` now expose `blockingSchedules` and `runningSchedules`.

## 0.29.11 (2026-12-13)

- **Pre-stripped JavaScript runtime for installed releases (`tsconfig.build.json`, `scripts/build-dist.mjs`, `scripts/build-release.sh`, `bin/carl`).** Release bundles now ship pre-stripped ESM JavaScript in `dist/` alongside `src/`. `bin/carl` runs `dist/main.js` on plain Node without `--experimental-strip-types`, eliminating the ~33 MB runtime TypeScript-stripper WASM footprint (~48% lower dirty memory, ~37% lower RSS) and speeding up gateway and CLI startup by ~1.5×. Git checkouts keep running `src/main.ts` directly with zero build step (or `dist/main.js` with `CARL_USE_DIST=1`).
- **Non-blocking startup (`src/providers/agy.ts`, `src/brain.ts`, `src/gateway.ts`).** `agyProviderConfig` now serves fresh cache, stale disk cache, or explicitly configured model IDs immediately and refreshes `agy models` asynchronously instead of blocking startup for several seconds; the initial storage sweep is deferred off the startup critical path; and enabled chat channels connect concurrently.

## 0.29.10 (2026-12-13)

- **Prompt idle restart after deferred updates (`src/update.ts`).** When an external `carl update` or `carl update --rollback` defers signalling a busy gateway and records `restartPending` in `state/update.json`, the gateway now polls local update state every 15 seconds (with no network calls, even when periodic release checks are off) and restarts onto the newly installed release as soon as active runs and schedules finish, instead of waiting up to 24 hours for the next daily update tick. Rollbacks also clear any stale `installed` record.

## 0.29.9 (2026-12-13)

- Updated the bundled runtime to Gauss `v0.8.0` (`package.json`, `package-lock.json`), picking up Gauss `0.7.0` and `0.8.0` updates (interactive slash commands, Antigravity ACP/headless/picker fixes, and non-blocking TUI update support).

## 0.29.8 (2026-12-12)

- Updated the bundled runtime to Gauss 0.6.2. This keeps Carl on the current Gauss release; no change to Carl's gateway behavior.

## 0.29.7

- Updated the bundled runtime to Gauss 0.6.1, which keeps direct OpenAI Responses requests associated with the same conversation when a session ID is supplied.

## 0.29.6 (2026-12-12)

- **Updated bundled runtime to Gauss `v0.6.0` (`package.json`, `package-lock.json`).** `/login` in a session and `gauss login` on the command line sign in with ChatGPT (OpenAI's ChatGPT-plan flow) and store the sign-in in the same owner-only `auth.json` entry Steak Pi uses, so one sign-in serves both; `/model` with no argument opens a filterable selection list of the models your sign-ins offer (ChatGPT account catalog, `agy` catalog, current model) with an effort list where the model has effort levels; a slash-command prefix with exactly one match runs on Enter. An expired ChatGPT sign-in is renewed with its refresh token under Steak Pi's own `auth.json.lock` (re-reading the file inside the lock and keeping every other entry) so Gauss and Steak Pi never revoke each other's rotated tokens, and a refused renewal names the cause and says to run `/login`.

## 0.29.5 (2026-12-12)

- **Updated bundled runtime to Gauss `v0.5.1` (`package.json`, `package-lock.json`).** On the Antigravity provider, `agy` model and effort selection now maps an effort-suffixed id to the session's base model plus its separate thought level and refuses an unoffered model or effort with a named error instead of silently running agy's default Gemini model; the `agy` model catalog and the separate Gemini subscription usage meter are available to the runtime. The `openai` provider at `api.openai.com` falls back to the ChatGPT-subscription sign-in Steak Pi already stores when no API key is configured, so a ChatGPT plan runs GPT models with no second login (read-only token, never logged, never sent to a custom base URL).

## 0.29.4 (2026-12-11)

- Bumps the bundled Gauss runtime to v0.4.7. On the Antigravity provider, a long Carl `bash` call is now clamped below the MCP tool deadline and tells the agent to run long work detached (`nohup CMD > LOG 2>&1 &`) and poll it, instead of running past the deadline and reopening the session.
- A command that prints the `gauss-tools failed to load` text late in its output no longer restarts a healthy session (Gauss checks the whole result).

## 0.29.3 (2026-12-11)

- **Updated bundled runtime to Gauss `v0.4.6` (`package.json`, `package-lock.json`, `src/brain.ts`).** Picks up Antigravity ACP single-call `bash` timeout clamping below the HTTP MCP deadline (default 170s, with detached-work guidance), automatic same-turn ACP session/bridge recovery after MCP transport failures, unique per-session ACP `tool_use_id` prefixes, built-in finish guard, and `--session-id` startup launch-pin files. `Brain` now checks pre-0.28 legacy `.jsonl` sessions before `GaussAgent` writes an initial empty `transcript.json` on startup so legacy carry-over continues to work cleanly.

## 0.29.2 (2026-12-11)

- **No change to the running gateway.** The multi-agent test now generates its API key per run instead of a literal key-shaped string, so secret scanners see nothing to flag. The README benchmarks were re-run stock against stock: Carl on the Pi SDK against Carl on Gauss.

## 0.29.1 (2026-12-11)

- **Auto-update restarts never interrupt active turns or schedule runs (`src/update-restart.ts`, `src/update.ts`, `src/cli-main.ts`, `src/scheduler.ts`, `src/gateway.ts`).** `UpdatePlugin.apply()` and `signalGateway()` re-check active chat turns and running schedules right before applying or signalling `SIGUSR2` (deferring via `restartPending` when busy), and the `SIGUSR2` restart handler now defers and undrains instead of force-exiting when active work is still running past `UPDATE_RESTART_MAX_WAIT_MS`.

## 0.29.0 (2026-12-11)

- **One gateway runs many agents (`agents` in `carl.json`; `src/cli-main.ts`, `src/gateway.ts`, `src/plugins.ts`).** List other agents' homes (`"agents": ["~/.carl-team"]`) and the one gateway process runs each as its own bot (own config, token, persona, schedules, API port) beside the first. There is no second gateway per agent, so no second install link to fall behind on updates: the first agent updates the process, the restart waits until every agent is idle, and all of them come back on the new release together. An extra agent that fails to load or start is logged and skipped. Documented in `docs/CONFIGURATION.md`.

## 0.28.5 (2026-12-11)

- **Telegram reconnects within 10 s after a network drop (`src/channels/telegram.ts`).** A DNS or offline failure (Wi-Fi blip, sleep/wake) used to back the poll off to 60 s, so UltraBot showed "Connecting" and logged `getUpdates failed (0)` for a minute after the network was already back. Network-level failures now wait at most 10 s; server errors (429/5xx) keep the 60 s cap. Recovery is logged (`telegram poll recovered`).

## 0.28.4 (2026-12-10)

- **Updated bundled runtime to Gauss `v0.4.2` and aligned model context-window defaults (`package.json`, `src/model-registry.ts`, `src/providers/claude-code.ts`).** Models with omitted or unlisted context windows now resolve from on-file model catalogs via Gauss's `lookupModelContextWindow` and default to `1,000,000` tokens (`DEFAULT_CONTEXT_WINDOW`) instead of 200k/128k, and `claude-fable-5-2` (1M context) is registered on the `claude-code` route.

## 0.28.3 (2026-12-10)

- **Fix narrow-viewport Psyche editor horizontal overflow (`src/portal/static/app.css`).** Constrained narrow `.columns`/`.row` grid tracks to `minmax(0, 1fr)` and `.document` textareas to `max-width: 100%; min-width: 0` so `field-sizing: content` textareas never push off-screen on narrow/mobile viewports, and widened `.ledger` left padding so two-digit Shadow list numbers stay aligned inside the column.

## 0.28.2 (2026-12-10)

- **Updated bundled runtime to Gauss `v0.4.1`** (faster module load, 125× faster Anthropic SSE scanning, 3× faster compaction, 10× faster background bash completion, clean redacted API errors).
- **Performance & reliability hardening (`src/brain.ts`, `src/cli-main.ts`, `src/mcp-client.ts`, `src/sandbox.ts`, `src/server.ts`, `src/gateway.ts`, `src/scheduler.ts`, `src/reply-text.ts`).** `carl doctor` runs up to 4.7× faster, sandboxed reads/writes are 2× faster, 200k-char streamed reply CPU drops 20× (~370 ms → 18 ms), MCP servers run in their own process group for leak-free cleanup, output caps prevent unbounded MCP payloads, and shutdown/API handling cleanly covers 413/400/503 responses, `/stop` message preservation, content-filter fallback, local prompt date, and surrogate-safe truncation.
- **Web portal visual & UX polish (`src/portal/static/*`, `src/portal/api.ts`).** Log timestamps display in local time with clean structured formatting, narrow schedule cards label Next/Last with bold names and distinct status/Remove styling, desktop chat caps column width with aligned Send edge and empty state, narrow chat gives messages 72% of viewport height with zero horizontal overflow, Status removes duplicate version display and fixes fallback wrapping, and unsafe markdown/hidden errors are hardened.

## 0.28.1 (2026-12-10)

- **Send `x-opencode-session` and `x-opencode-client` headers to `opencode.ai` endpoints (`src/model-registry.ts`, `src/brain.ts`).** Endpoints on `opencode.ai` require a session routing header (`x-opencode-session`) and rejected requests with HTTP 400 `MissingSessionID` after the Gauss migration. Carl now attaches the conversation's session ID (or a fresh UUID for one-shot calls) whenever the resolved `baseUrl` targets `opencode.ai`, while respecting explicit operator overrides.

## 0.28.0 (2026-12-10)

- **Carl is now powered by [Gauss](https://github.com/michael-berardi/gauss); the Pi SDK and TypeBox are removed from the Carl stack (`src/brain.ts`, `src/model-registry.ts`, `src/builtin-tools.ts`, `src/mcp-client.ts`, `src/providers/*`, `package.json`).** Replaces `@earendil-works/pi-coding-agent`, `typebox`, and `vendor/ultracompress` with `gauss-harness` (zero third-party runtime dependencies) plus Carl's native stdio MCP client (with deferred `tool_search`/`mcp_call` for large toolsets and sandboxed VM `codemode`), native file/shell tools under the existing Seatbelt sandbox and approval guard, and deterministic zero-LLM compaction.
- **Paired, interleaved A/B benchmark vs Carl 0.27.4 (6-task gateway suite, same model & workspace):** installed `node_modules` drops from 117 packages / 118.1 MB to 1 package / 0.64 MB (−99.5%); cold `carl prompt` drops from 6,634 ms to 206 ms (32× faster); gateway boot drops from 642 ms to 309 ms (2.1× faster); idle/active RAM drops from 172.7/108.6 MB to 99.5/64.1 MB (−42%); total 6-task wall time drops from 65.3 s to 51.5 s (−21.2%); total prompt tokens drop from 65,664 to 58,094 (−11.5%); uncached billable input tokens drop from 11,218 to 2,185 (−80.5%) with cache hit rate rising from 82.9% to 96.2%; long-context + compaction drops from 25.3 s to 16.8 s (−33.7%); 6/6 correctness and guard safety parity.
- **Conversations carry over.** The first message after the update brings the words of each conversation's old session into its new transcript; tool output is not carried. `/new` keeps the previous transcript on disk instead of replacing it.
- **What to check before updating.** Built-in providers are now `anthropic`, `openai`, `openrouter`, `gemini` and `openai-codex`; any other needs an entry in the agent folder's `models.json`. MCP servers reached by a `url` are skipped and logged (only those started by a `command` run), and extensions get a smaller API ([docs/MODULES.md](docs/MODULES.md)). `carl doctor` names a configured model that can no longer be called.
- **Tool calls are checked before they are asked about or run (`src/tool-args.ts`).** A call cut off in mid-answer is refused instead of emptying the file it meant to write. An edit's approval card shows both the text removed and the text put in.
- **Failures move on as before.** Outages, refusals and lost networks are recognised from Gauss's errors; with no fallback configured, a passing failure is tried three more times on the same model before anything was written.
- **`carl login openai-codex` signs in through the browser**, and model logins are refreshed by one process at a time, so two Carl processes cannot spend the same refresh token.

## 0.27.7 (2026-12-10)

- **A restart someone asked for no longer uses up a schedule's resumes (`src/scheduler.ts`).** Each time UltraTerm quit or relaunched, or an update restarted the gateway, a running schedule was recorded as interrupted and its rerun spent one of its `maxResumes`. On 2026-12-10 nine UltraTerm restarts used all five resumes of a 5-hour job, which then sat `interrupted` until its next day's slot. A clean, requested stop (SIGTERM, SIGINT, SIGHUP, or a restart for an update) now reruns the job without touching `resumeCount`; it is counted separately in `plannedResumes` and capped at 50 so a job that restarts its own gateway cannot loop. A crash (the job was still `running`, no clean stop recorded) or a gateway that stopped on its own error spends the budget as before. A completed run resets both counts.

## 0.27.6 (2026-12-10)

- **A schedule that loses this machine's network is retried in minutes, not reported as failed (`src/scheduler.ts`).** When DNS or the connection dropped mid-run (`getaddrinfo ENOTFOUND opencode.ai`), every remote model failed the same way, so the fallback chain could not help: the run was reported to the operator's chat as `Schedule "ultrabot-queue-check" failed` and waited for its next slot. A prompt or built-in run that fails with a DNS or connection error (not a loopback server, not a provider refusal) is now recorded as interrupted (no failure in UltraTerm, no waste blocker), retried after 2 minutes, up to 3 times in a row, with no chat message; a fourth loss in a row is reported. The wait is stored as its own `netRetryAt`, so a restart during the wait keeps the retry time without using the job's restart-resume budget, while a restart that cuts a running retry resumes it like any other cut run. Pausing or resuming a job starts its retry budget over. Command jobs and scheduled posts keep their own behaviour.
- **`waste.progressExitCodes` now means what it says (`src/scheduler.ts`).** It was documented as "this exit code means made progress, more left (not a failure)" but only the waste check read it; the run itself was still a failure delivered to chat. A command job exiting with a listed code is now recorded as ok (its exit code stays in the run history, so `carl schedules audit` still counts progress exits) and nothing is delivered. Without the setting, the exit code still fails.
- **A prompt schedule cut at Carl's 30-minute run cap says so (`src/gateway.ts`).** It was reported as a bare `stopped`, which read like an operator stop; it now says `timed out: no result within 30 minutes (Carl's run cap); the run was stopped`, and repeated timeouts count toward the waste check's failure streak like other timeouts.

## 0.27.5 (2026-12-10)

- **An installed update now actually restarts the gateway (`src/scheduler.ts`, `src/cli-main.ts`).** After `carl update` the gateway waited for "nothing running" before restarting, but the scheduler kept starting due schedules, so a busy gateway (back-to-back queue checks and feedback intake) stayed on the old version for hours. While an update restart is pending, due schedules are now held (their slots stay due and run right after the restart) and an operator's forced run still goes through. An agent's or UltraTerm's unforced run request during that window says it was not started (UltraTerm gets HTTP 409) instead of claiming it started. Chats are not held, so the wait is capped at 30 minutes; past that the gateway restarts the way a normal restart does and interrupted schedules resume at the next start.
- **The stop-grace tests run again (`src/shutdown.ts`).** `test/schedule-stop-grace.test.ts` imported `cli-main.ts`, which runs the CLI on import, so the file printed help and exited without running its tests. The shutdown timing helper moved to its own module; all five tests in that file run now.

## 0.27.4 (2026-12-10)

- **A Claude organization that refuses subscription OAuth now fails over instead of failing the run (`src/providers/claude-code.ts`, `src/router.ts`).** Claude answered one login with `HTTP 403: OAuth authentication is currently not allowed for this organization.` Carl did not treat that as a refusal of that login, so it never tried the other configured Claude login and never moved on to `fallbackModels`; the Telegram chat got "Run failed". That refusal now counts as an account refusal (the next Claude login is tried and the refused one cools down) and as a plan refusal for routing (the turn continues on the next fallback model). The match is the OAuth wording only (one shared `OAUTH_DISALLOWED` pattern), so other "not allowed for this organization" policy errors are unchanged; a refused login is benched for 6 hours, and the failure counts as infrastructure, not a behaviour lesson. Tests cover two-login failover on this 403, the 6-hour cooldown and the non-matching cases.

## 0.27.3 (2026-12-09)

- **Gateway shutdown now honours `stopGraceSeconds` (`src/cli-main.ts`, `src/scheduler.ts`).** The gateway's hardcoded 8-second exit timer cut off `Scheduler.stop()` before a long command job's `stopGraceSeconds` could finish and save its interrupted state. Shutdown now extends the hard exit ceiling to `max(8 s, longestActiveStopGrace + 5 s)`, while keeping the 8-second ceiling when no running job asks for a longer grace.
- **Per-schedule `maxResumes` and no alternating restart stalls (`src/scheduler.ts`).** Restart recovery previously cleared `resumed` whenever a second restart declined to rerun a job, so a third restart flipped it back on — alternating between running and sitting idle across restarts. Exhausted jobs now stay paused until their next slot (tracked via `resumeCount`), and checkpointed command jobs can set operator-only `maxResumes` (`0` to `50`, default `1`) in `schedules.json` so they resume cleanly across repeated restarts and reset their budget once a fresh slot runs or completes.

## 0.27.2 (2026-12-08)

- **Transient upstream outages and mid-turn empty errors now fail over cleanly (`src/router.ts`, `src/brain.ts`).** Providers that report `temporarily unavailable`, `upstream_error`, or `model_backend_error` — or open an empty thinking block before aborting with an error — were not classified as silent outages, so scheduled and interactive runs failed instead of moving to the next model in `fallbackModels`. Outage detection now recognises those messages (2-minute cooldown), empty thinking or whitespace-only text blocks count as no output, and an `agent_before_settle` hook omits the failed empty response and continues mid-turn on the next fallback model without duplicating the prompt or already-completed tool calls. Conversations explicitly pinned off `carl/auto` never silently fall back.

## 0.27.1 (2026-12-07)

- **An update no longer deletes the release a running gateway is still using (`src/update.ts`).** After an update the gateway keeps running its old release until it is idle and restarts, but pruning kept only the folders a link named. `carl update` deleted the running 0.25.7 folder, so the gateway's next model run failed with "Extension path does not exist". Pruning, and retiring the rollback copy, now also keep every release a running process was started from. When the process list cannot be read in full (a sandboxed shell hides other processes), nothing is removed.

## 0.27.0 (2026-12-07)

- **A prompt schedule can skip its model run when nothing changed (`skipUnless`, `src/scheduler.ts`).** A queue check that runs every 20 minutes spent about 4.3M tokens a day, mostly to find the same state again. A schedule can now name a gate command that prints a fingerprint of what it acts on. Carl runs it first, in the shell sandbox and with no model, and skips the model run when the fingerprint matches the last real run's. The job still runs at least every `maxSkipMinutes` (default 360), always runs when the gate fails, times out (60 s) or prints nothing (logged with the cause), and a portal Run always runs. Skips are recorded as `gate-skip` in the run history and never count as runs or waste. Operator-set in `schedules.json` only, validated live like the other fields.
- **The waste check's advice names the gate.** A schedule flagged for spend now recommends a `skipUnless` gate alongside a lower cadence.

## 0.26.1 (2026-12-07)

- **A schedule field this release does not know is kept, not erased (`src/scheduler.ts`).** Each save rewrote `schedules.json` from the gateway's memory, which held only the fields that release knew. A field added for a newer Carl was dropped by the older gateway still running: the `stopGraceSeconds` set for 0.25.7 on the scraper and describe jobs was gone before the gateway restarted onto 0.25.7. Unknown fields now mirror the file (added, changed or removed outside), are logged once when taken, and run state is still never read from the file. A test fails if a Job field is missing from the known list.

## 0.26.0 (2026-12-07)

- **A wasteful schedule is raised as a blocker instead of quietly burning runs and tokens (`src/schedule-waste.ts`, `src/scheduler.ts`).** Every run is now recorded in `CARL_HOME/state/schedule-runs.jsonl` (status, outcome, output hash, exit code, error, tokens and cost when the run reports them; never the output itself), bounded to its newest 4000 records under 2 MB. After each run Carl reads the last 7 days (no model call) and flags a schedule whose latest runs keep failing with the same cause (3 in a row), whose latest runs keep spending tokens with nothing to show (6 in a row that together spent 200k tokens), whose runs start before the previous one ended or pass their next slot in a quarter of runs or more, that duplicates another enabled schedule's work, or whose spend per day is above a floor (1M tokens or 2 in cost) that its useful runs do not justify (250k tokens or 0.5 per useful run). A quiet check that costs nothing is never waste, and a run a restart or stop cut short never counts. Each finding carries the run evidence and a concrete recommendation (lower the cadence, pause, fix the cause, merge), and goes to the home chat as one message per schedule and to the log. It is raised once and again only when it materially changes (a new cause, or spend per day doubled); a finding gone for a week is forgotten. A flagged schedule is never paused or removed automatically.
- **Per-schedule `waste` settings in `schedules.json`.** `{"off": true}` never flags a schedule; `{"progressExitCodes": [3]}` says a command's exit 3 means "made progress, more left", not a failure; any threshold overrides its default for that schedule. Operator-set only (the agent's schedule tool cannot set it), adopted live, and an invalid value is rejected with a warning naming the field.
- **`carl schedules audit [--days N] [--json]` (`src/cli-main.ts`).** Runs the same check on demand over the run file and, for runs from before this release, the gateway log (a run cut short by a restart is recognised there too); the default window is 7 days. It prints a verdict per schedule (OK, WASTEFUL or UNNECESSARY) with its run counts, tokens per day, the reasons and the fix, and lists what could not be checked.

## 0.25.7 (2026-12-07)

- **A restart no longer kills a long command schedule before it can save its work (`src/scheduler.ts`).** On stop, a running command job got 2 s, then SIGTERM, then SIGKILL 0.5 s later. A daily scraper that needs about 15 s after SIGTERM to close its runs was cut off, and two of its runs were left open and later marked failed. A command job can now set `stopGraceSeconds` (0 to 600) in `schedules.json`: it gets SIGTERM at once and is SIGKILLed only after that grace. Jobs wind down side by side, so a restart waits for the longest grace, not the sum. Jobs without the field behave as before. An invalid value is rejected with a warning naming the field, and a job that had to be killed is logged with its grace.

## 0.25.6 (2026-12-06)

- **`carl schedules`, `carl ask` and `carl prompt` no longer act as a second gateway on `schedules.json`.** They loaded schedules as the gateway does, so a job the gateway was running showed as "interrupted by restart" and those commands could write that state back. They now open schedules read-only (passive), as the CLI's other paths already did.

## 0.25.5 (2026-12-06)

- **Malformed edits in `schedules.json` are rejected cleanly (`src/scheduler.ts`).** Each edited definition field is validated before the gateway takes it (`name`, `when` and `deliver` must be non-empty strings, a new `when` is dry-run before applying, `prompt`/`command`/`model` must be strings, `onlyIfOutput`/`unsandboxed` must be booleans, and `timeoutMinutes` must be a finite number `>= 1`). An invalid value keeps the previous definition, logs a warning naming the field and cause, and still lets a later valid fix in the file take effect. Command timeouts also guard against non-numeric values so a bad value never times out immediately.
- **Live schedule edits are persisted on the tick that adopts them (`src/scheduler.ts`).** When `schedules.json` changes while the gateway is running, the recomputed `nextRunAt` is saved right away so a restart never fires at the pre-edit time.
- **Only reconciled schedules update the live-edit snapshot (`src/scheduler.ts`).** Skipped post rows keep their previous snapshot instead of being overwritten by unapplied file contents.
- **Feedback errors name their stage and cap oversized response chunks (`src/feedback.ts`).** Ack failures now log `feedback ack failed` instead of `feedback feed failed`, and `readCapped` slices each incoming chunk to the remaining byte budget before buffering.

## 0.25.4 (2026-12-06)

- **Edits to an existing schedule in `schedules.json` now take effect while the gateway runs.** Before, the gateway kept its in-memory copy and its next save wrote the old definition back, so a longer `timeoutMinutes` or a changed `command` was silently lost. The gateway now takes the definition fields (`name`, `when`, `prompt`, `command`, `deliver`, `onlyIfOutput`, `model`, `timeoutMinutes`, `unsandboxed`) from the file when they changed there, logs which fields it took, and recomputes the next run when `when` changed. Run state and post jobs are never taken from the file.
- **Command jobs may run up to 12 hours.** `timeoutMinutes` was silently capped at 240, so a longer job was killed early with a timeout error. A value above 720 is clamped and logged as a warning.

## 0.25.3 (2026-12-06)

- **Feedback error codes read from nested error bodies (`src/feedback.ts`).** Feeds that answer `{"error": {"code": "D1_BUSY", "message": "..."}}` now have that code and message in the log. Previously only top-level `{code, message}` was read, so codes such as `D1_BUSY` never showed up. Flat bodies still work.
- **A busy `/ack` is retried and warned about, like the feed (`src/feedback.ts`).** An acknowledgement answering 429/502/503/504, timing out or hitting a network error is now retried once in the same poll, honouring `Retry-After` (capped at 60 s). It is logged at `warn` as `feedback ack busy, will retry next poll` and becomes an `error` only after the same four consecutive failures as the feed. Previously a single `ack HTTP 503` was logged as an error right away. Other ack failures stay errors and now name the server's code and message, sanitized.
- **Error bodies are read up to 4 KB only (`src/feedback.ts`).** Carl stops reading an error response after 4 KB and cancels the stream. Previously it read the whole body before truncating, so a huge or endless body could stall a poll until the request timed out.

## 0.25.2 (2026-12-06)

- **Busy feedback feeds are warnings, not errors (`src/feedback.ts`).** A feed answering 429/502/503/504, a timeout or a network error is now retried once in the same poll, honouring `Retry-After` (capped at 60 s, 5 s when absent), and logged at `warn` as `feedback feed busy, will retry next poll` with the status, the server's code (for example `D1_BUSY`) and the failure count. Only four consecutive failures (one hour at the default interval) escalate to `error`. Other 4xx and 500 answers stay errors and now name the server's code and message, sanitized (token, emails and long secret-like strings removed, truncated). Previously a feed briefly overloaded on the server side logged `feed HTTP 500` as an error every time.

## 0.25.1 (2026-12-04)

- **Unattended follow-up flag for trusted MCP job-queue calls (`src/guard.ts`, `src/config.ts`, `src/brain.ts`, `README.md`).** Added optional `ultraterm.followUpFlag` (a regular expression matching trusted-MCP `"server/tool"` names; off by default). When configured and a matching trusted-MCP tool is called during an unattended turn with no operator message attached (schedules, API, webhooks) and without an explicit `relayedFrom` field, `shellGuard` sets `coordinatorFollowUp: true` on the call input before execution so autonomous follow-ups are not treated as relayed operator requests. Operator-attached turns, explicit `relayedFrom` calls, non-matching tools, untrusted MCP servers, and configurations without `ultraterm.followUpFlag` pass through unchanged.

## 0.25.0 (2026-12-03)

- **Replies carry what they reply to (`src/channels/telegram.ts`, `src/group-archive.ts`).** Previously a reply added context only when the replied-to message had plain text, so replying to a document (for example a report file another tool posted with the same bot token, which Carl never receives through `getUpdates`) gave the model nothing, and `group_history` could not show it either. Every reply now adds `[replying to #<id> from <sender>; <media>]` with its text or caption; a replied-to document is downloaded into the media folder and handed to the model like a received file; and the replied-to message is archived once in the group history when missing.
- **PDF attachments become readable text (`src/attachments.ts`).** A received PDF is converted with `pdftotext -layout` (30 s timeout, 1 MiB text cap, `0600` output next to the file) and the note points to the `.txt`. When extraction fails, the note names the cause (`pdftotext not found`, no extractable text, timeout), so the model never reads raw compressed PDF bytes. The `.txt` lives in the media folder and follows the same retention as the original attachment.

## 0.24.1 (2026-12-02)

- **Silent turns across every channel and webhook (`src/reply-text.ts`, `src/brain.ts`, `src/channels/telegram.ts`, `src/channels/discord.ts`, `src/channels/slack.ts`, `src/hooks.ts`, `src/scheduler.ts`, `src/work.ts`, `src/gateway.ts`).** Previously only scheduled runs recognized silence markers, so when a model chose not to reply to a group message (for example banter or a thank-you directed to someone else while an open ask forwarded the askee's messages) it had no protocol to stay quiet and could post narrated silence such as `(No reply — nothing to add.)` into chat. Carl's operating rules now instruct the agent to output only `NO_REPLY` when a message needs no reply; Telegram, Slack, Discord, webhooks and schedules share one `isSilentReply` detector that suppresses `NO_REPLY`, `[SILENT]`, `HEARTBEAT_OK` and single parenthesized/bracketed no-reply stage directions without swallowing ordinary prose ("No reply from the client yet.") or markers followed by real content. Streaming drafts hold silence prefixes (`couldBeSilentReply`) and delete any earlier tool-line draft if the turn ends silently; `workStatusCheck` and individuation's `collectBehaviourReplies` skip unsent silent turns.

## 0.24.0 (2026-12-01)

- **Upgraded Pi SDK to `1.7.0` (`package.json`).** Updates `@earendil-works/pi-coding-agent` (and its `pi-ai`, `pi-mcp`, `pi-codemode`, `pi-agent-core` graph) from `1.5.0` to `1.7.0` and removes the obsolete `undici@8.12.2` override (now deduped cleanly at `undici@8.12.4`). Brings upstream fixes for model catalogs and reasoning replay, Codex thinking-level handling, OpenRouter/Anthropic request stability, quadratic `fetchModels` stalls, MCP stdio large-message copying and POSIX subprocess cleanup, Streamable HTTP SSE blocking, and automatic image downgrade when switching to non-vision models.
- **Orphaned and duplicate `toolResult` pruning (`src/budget.ts`).** Added a turn-scoped `context` hook (`pruneOrphanToolResults`) that strips orphaned, out-of-turn, or duplicate `toolResult` entries whose `toolCallId` does not match an unanswered `toolCall` in the immediately preceding surviving (non-errored, non-aborted) assistant message, preventing HTTP 400 payload rejections after interrupted turns or compaction cuts without mutating session transcripts on disk.
- **Linear-time streaming and surrogate-safe truncation (`src/reply-text.ts`, `src/budget.ts`, `src/channels/format.ts`, `src/channels/telegram.ts`).** Tightened `stripReasoningTags`'s fast-path guard to `/<\/?think/i` so ordinary prose containing the word "think" skips full regex splitting on every streamed token delta, and added UTF-16 surrogate-safe slicing (`safeSliceHead`, `safeSliceTail`, `safeSplitIndex`) across tool-result spilling, Telegram Markdown chunking, captions, plain-text fallbacks, approval cards, and Telegram/Slack/Discord draft previews so astral Unicode / emoji pairs are never split into invalid lone surrogates.
- **Idle session RAM reclamation and restart-safe `idleResetMinutes` (`src/brain.ts`).** `disposeIdle` now always releases inactive sessions from memory after 30 minutes even when `idleResetMinutes` is longer, remembering last activity across disposal and reading the last user/assistant message timestamp from a bounded tail of the newest session transcript across restarts so non-message writes never reset the idle clock.
- **Faster, lighter web portal and spawn cleanup (`src/portal/api.ts`, `src/portal/static/app.js`, `src/server.ts`, `src/providers/agy.ts`, `src/channels/telegram.ts`).** Portal chat streaming supports opt-in incremental SSE `delta` frames (preserving full `text` frames for existing clients), `transcript()` reads bounded tail windows with sanitized limits instead of synchronously loading entire multi-megabyte session files, static assets are cached in memory with SHA-256 content ETags and `304 Not Modified` support, hidden browser tabs pause `/carl/status` polling until visible again, and synchronous `spawn()` failures in `agy` and Telegram STT clean up resources cleanly.

## 0.23.0 (2026-12-01)

- **Calibrated individuation proposal auto-adoption (`src/psyche.ts`).** Replaced blunt bare-noun keyword blocking in `classifyProposal` with action- and boundary-aware checks. Genuine `[phrasing]` and `[verify]` habits about Carl's own replies — such as leaving internal queue IDs out of client-group replies, writing one concise correction without meta-commentary, or labelling whether quoted prices, fees or legal requirements came from a live page or memory — now auto-adopt as reversible standing procedures instead of piling up in the operator's decision queue. Proposals that genuinely require the operator (asking the operator to decide a policy, credentials/permissions/approval authority, spending money or commercial terms, personal/client data or commitments, outbound messages to other channels, or runtime/code/config changes) continue to queue for decision.
- **Delivered-only reply evidence, user context, and Persona awareness (`src/gateway.ts`, `src/psyche.ts`).** `individuate()` now reads only delivered assistant replies via `collectBehaviourReplies`, skipping intermediate `toolUse` narration, drafts intercepted before delivery by a `[Carl check]` retry, and replies withheld by the send-time check (already logged in shadow), and pairs each delivered reply with its triggering user prompt and timestamp. The individuation prompt also receives `persona.md` and currently pending proposals so it stops flagging ordinary compliance with operator requests, inventing contradictions from unsent drafts, or asking the operator to confirm rules already set in Persona.
- **Approve and decline queued proposals (`src/psyche.ts`, `src/gateway.ts`, `src/cli-main.ts`).** Added `/reflect approve <id>` / `carl reflect --approve <id>` (promotes a pending proposal into an applied standing procedure) and `/reflect decline <id> [reason]` / `carl reflect --decline <id> [reason]` (marks it declined so future passes do not re-queue it).
- **Fixed `workStatusCheck` false positives and client-group job-ID trap (`src/work.ts`, `src/brain.ts`).** `STATUS_CLAIM` no longer trips on meta-talk about `"queue status"` or `"queue details"`, its retry prompt no longer tells the model to resend an unchanged reply (which guaranteed withholding), and it respects Persona on whether to show job IDs instead of forcing unrelated job IDs into client groups.

## 0.22.0 (2026-12-01)

- **Built-in read-only `web_fetch` tool (`src/web-fetch.ts`).** Carl agents can now open and read public `http://` and `https://` links directly without shell access, enabled via `"web_fetch"` in `tools` (and included in the default `tools` list alongside `read`, `bash`, `edit`, `write`). Restricted group bots configured with `["read", "web_fetch"]` can inspect shared links without exposing `bash`, `edit`, or `write`.
- **SSRF-hardened, zero-dependency fetcher.** Validates schemes and rejects embedded credentials, blocks local/internal hostnames and every non-public IPv4/IPv6 range (loopback, RFC 1918, CGNAT, link-local/metadata, ULA, multicast, reserved, IPv4-mapped IPv6, NAT64, 6to4), requires every DNS record to be public, pins the validated IP per hop to prevent DNS rebinding, and re-validates every manual redirect hop (up to 5).
- **Readable extraction, bounds, and honest bot-challenge reporting.** Handles `gzip`, `deflate`, and `br` with hard wire (2 MiB) and decompressed (4 MiB) byte caps and a 15 s timeout, extracts titles, descriptions, headings, and resolved links from HTML, wraps content in an explicit untrusted-data boundary, sends `DNT: 1` with no cookies or identifying headers, writes nothing to disk, and reports site anti-bot/CAPTCHA challenges honestly instead of dumping interstitial HTML.

## 0.21.0 (2026-12-01)

- **Native Antigravity (`agy`) provider (`src/providers/agy.ts`).** Carl can now route primary or fallback turns through the official `agy` CLI (`agy acp --process-per-session --disable-telemetry`) using the operator's own login, with zero hardcoded model IDs. Models are discovered from `agy models` (with a private `0600` cache, 10-minute positive TTL, and exponential backoff on failures/throttles so it never probe-storms) and merged with any `agy/<id>` explicitly named in `carl.json`.
- **Sandboxed tool boundary preserved.** Every `agy` turn runs with `clientCapabilities: {}`, `STEAK_PI_ACP_HOST=1` (suppressing nested plugin MCP/hooks), and a per-session loopback HTTP MCP bridge (`127.0.0.1:0`, constant-time 256-bit Bearer token) exposing only Carl's declared Pi tools; all native `agy` and external MCP permission requests are rejected unconditionally so Carl's Seatbelt sandbox and approval guards remain the sole execution path.
- **Fallback chain integration.** `router.ts` recognizes `RESOURCE_EXHAUSTED` alongside quota/rate-limit errors so Carl falls cleanly onto `agy/*` when Claude is exhausted and moves cleanly to the next configured fallback if `agy` hits a quota limit.

## 0.20.1 (2026-11-30)

- Point UltraVox settings path at `com.paretocybernetics.ultravox`.

## 0.20.0 (2026-11-30)

- **Per-group work permissions.** A Telegram group's `work` can now list `allowFrom`, the numeric Telegram user ids of the members who may queue or stop that group's work. The operator (`telegram.allowFrom`) always may; `[]` means the operator only; without `allowFrom` every member may, exactly as before. The ids are validated at load (positive whole numbers only, duplicates dropped) with an error that names `telegram.groups[i].work.allowFrom`.
- **Checked against the verified sender, for the whole turn.** The Telegram channel passes each message's own sender id to the brain, which records every sender of a running turn, including anyone whose message is steered into it. In a group with `allowFrom`, `work_queue` and `work_stop` refuse unless every one of those senders is the operator or listed, so an unlisted member cannot borrow a listed member's or the operator's turn, and a name the model writes in `requested_by` never counts. A refusal happens before the queue or stop command runs, records nothing in the work ledger, and is not reported to the operator as a queue failure; with no known sender the tools refuse. The operator's direct chat, the CLI, the API and schedules act as before.
- **The group knows its own policy.** A group conversation whose work has `allowFrom` gets one line in its system prompt naming who may queue or stop work there: the operator and that group's own listed members, never another group's.

## 0.19.5 (2026-11-30)

- **Hardened multi-login Claude failover and model fallback.** `streamClaude` now recognizes text-only rate-limit, usage-limit, quota, billing, and auth-expired refusals (status-gated so HTTP 400/500 errors do not falsely switch logins), skips warm-spare cold retries on account refusals, normalizes trailing slashes across cooldown keys, thinking-signature tags, and warm-spare keys, avoids emitting duplicate stream `start` events on failover, and honors provider reset hints for per-login cooldowns (60 s to 6 h, race-safe against concurrent calls). When every configured Claude login refuses, Carl surfaces the earliest login cooldown and quota cause so the model router immediately falls back to the next configured model and benches Claude only until the earliest login frees up.
- **Resilient account ordering and startup fallback checks.** UltraTerm compatibility's `orderClaudeAccounts` keeps non-signed-out configured backup logins behind eligible accounts (preserving 25% hysteresis across normalized paths) so a mid-minute 429 or stale cooldown snapshot never drops a backup login. `router.ts` now also parses Claude CLI's `"hit your limit · resets 1pm"` format (without `"at"`), and `Brain.init` warns at startup whenever a configured `fallbackModels` entry lacks credentials in `agentDir` or has a missing Claude CLI.

## 0.19.4 (2026-11-30)

- **File attachments from `send_message` actually deliver.** Fixed a gateway outbox wrapper bug where the third `file` argument passed by `send_message` was silently dropped before reaching `Gateway.send`; attachments now route to Telegram, Slack, and Discord as intended. Photo sends now also record filenames in the UltraTerm delivery log alongside document sends.
- **Deprecated and plan-ineligible models fall back cleanly.** The model router and provider-failure classifier now recognize HTTP `410` / `ModelDeprecated`, `"model ... isn't included in ..."`, unconfigured providers, and provider throttling messages while status-anchoring 402/429 codes so bare numbers in unrelated errors do not falsely bench a model. `cooldownMs` now parses `"resets in Nh Mm"` and `"resets in Ns"` hints and validates `"resets at"` clock bounds.
- **Much faster lightweight CLI commands.** `carl --version`, `carl version`, `carl status`, `carl schedules`, `carl update`, `carl send`, `carl post`, and `carl app` no longer eagerly import the Pi SDK, gateway, or spawn `git` for standard checkouts. `cli-help.ts` now has zero runtime imports, and `SIGUSR2` restart handling ignores duplicate signals while draining.
- **Bounded disk hygiene and safer cleanup.** `sweepSpillDir` now also bounds agent scratch folders under `spill/tmp` (24 h) and `spill/cache` (7 d / 100 MB cap) with re-verified realpath containment, bounded traversal, and age-gated directory pruning; `sweepMediaDir` removes aged inbound attachments in `media/` (30 d) without touching agent-created files or subfolders; `HookJournal` prunes aged finished webhook rows hourly during operation.
- **Channel, streaming, portal, and lifecycle hardening.** `downloadCapped` now enforces a timeout and aborts oversized streams while reading instead of buffering first; Slack and Discord chain draft edits before sending the final reply (eliminating duplicate draft/final races) and use zero-copy upload blobs and cryptographic approval IDs; channel shutdowns cancel waiting approvals without recording fake operator denials on pending post cards; Telegram polling/typing/transcription timers and Claude Code SSE waiter timers are cleaned up cleanly; the web portal tail-reads `carl.log`, scans only the requested conversation folder, stops disconnected SSE runs (including queued ones), and avoids duplicate status polling.
- **Docs and wording polish.** Updated `README.md`, `PRIVACY.md`, `asks.ts`, `tools.ts`, and `approval-text.ts` for accuracy, provider neutrality, complete retention/cleanup documentation, and consistent command help.

## 0.19.3 (2026-11-28)

- **Group work requests keep their Telegram message IDs.** Telegram group messages now include `#<message_id>` in the sender header so the agent can cite the triggering message without an extra history call. When `work_queue` is called in a group with no `message_ids`, Carl falls back to the triggering message ID from the current turn's conversation history (race-safe against later group chatter, skipped for direct-chat calls and already-queued IDs) and attaches any files from that message. `WorkLedger.markQueued` now records every successful job even when `ids` is empty without writing `lastQueuedId: 0`, and handles malformed ledger records safely.

## 0.19.2 (2026-11-26)

- **Stronger UltraCompress release checks.** Regression tests now prove that, on the live path, the `vcc` policy and a model outside the configured image providers never start the CLI, and mutation checks confirm the frame-data and no-resend tests fail on the broken adapter. `vendor/ultracompress/UPSTREAM.txt` now describes the real Carl differences: snapshots and stats use `ULTRACOMPRESS_STATE_ROOT`, recall is confined to Carl's session root, and the settings-path override is test-only. Command names remain the same as upstream. No runtime behavior changed in this release.

## 0.19.1 (2026-11-26)

- **UltraCompress image snapshots work again.** Carl's vendored Pi adapter now reads the frame field the 0.7.1 CLI actually writes, so a snap frame reaches the model as a real PNG with the archived tool text preserved instead of an empty image. A block the engine leaves as text is remembered and is not re-sent on every later request, and a text-only model no longer starts the engine. An end-to-end test drives the adapter with a fake CLI and fails on the old frame spelling. The adapter is re-vendored from upstream v0.7.1 with Carl's state-root, recall-fence and command integration kept; `vendor/ultracompress/UPSTREAM.txt` records the exact upstream commit.
- **Bounded compaction with fewer surprises.** Pre-compaction snapshots keep the newest 10 within 14 days. Automatic summaries are capped at 16 KiB, with a recall hint for the omitted text; an explicit `/ultracompress` still asks for the full brief. The old "no estimated gain" cancellation is gone: it could leave a full context uncompacted, and UltraCompress now produces its brief instead. Free-text instructions after `/ultracompress` are dropped with a warning because the brief is deterministic; `keep:N` and `policy:auto|vcc|snap` still work.
- `vcc` no longer starts the CLI on the live path; the settings `snapshot.maxCount`, `snapshot.maxAgeDays` and `summaryMaxBytes` are configurable in `~/.pi/agent/ultracompress.json`; debug dumps use the OS temp directory; `/ultracompress-stats` shows adapter 0.6.1, `(not found)`, the summary cap and retention; a block whose transform fails twice stays text for the session.

## 0.19.0 (2026-11-26)

- **Update notice in the terminal.** After a command, on a terminal, Carl prints `carl <new> available (you have <current>) · run: carl update` and a dim second line with `carl update --auto on` and `carl update --skip`, at most once a day per version. It stays quiet without a TTY, in CI, in agent sessions, with `--json` and after an opt-out (`CARL_NO_UPDATE_CHECK=1`, `CARL_OFFLINE=1`, `"update": {"check": false}`; the gateway honours all three too). The check is cached for a day in one file under the platform cache dir and runs while the command runs; a failure is cached with its cause.
- **`carl update` asks first.** On a terminal it shows the release notes and asks `Install <new> now? [Y/n]`, then once `Install future updates automatically? [y/N]` (a no is remembered). New: `--check` exits 0 / 10 / 1, `--skip` hides one version, `--auto on|off|status` sets automatic installs in `carl.json`. Automatic installs stay off by default.
- **Telegram and the web app.** The home-chat notice has Update now / Skip this version / Turn on automatic updates buttons (`/update skip` and `/update auto on|off` as commands). The web app's Status page gets a banner (Install Update, Remind Me Later, Skip This Version, the release notes and an unchecked automatic-install box) and Updates rows with Check Now. A failed automatic install falls back to the notice.
- **Verified installs only.** A release-folder update downloads the release's `carl.tar.gz` and refuses it unless it matches the release's `SHA256SUMS`; there is no unverified fallback.
- **No leftovers.** The rollback copy is removed after the new version has run once (or seven days), never while a gateway still runs it; background installs log to one file under 256 KB; `carl update --auto off` removes the check cache. Privacy details moved to `PRIVACY.md`.
- **Tracking opt-out for child processes.** `DO_NOT_TRACK=1` is now a private default, is passed to npm during install and update, and reaches sandboxed shell commands and the post runner. The Pi SDK stays offline and Claude Code's telemetry stays off.
- **Privacy documented in one place.** `PRIVACY.md` now says what Carl sends and when, where local data lives and how to delete it, including the UltraTerm receipts log and the web app's browser key; the README keeps a short summary.
- **Privacy regression tests.** The suite fails if a telemetry or analytics package or a known telemetry endpoint is reintroduced, if the tracking opt-out disappears, if the release check starts sending an identifying header, or if the README Privacy section grows past six lines.

## 0.18.12 (2026-11-25)

- **Hardened git-checkout self-updates across rewritten tags/history.** `carl update` on a git checkout now fetches tags with `--force --tags` so re-annotated or rewritten tags do not fail with "would clobber existing tag", and when `git merge --ff-only` cannot fast-forward because upstream history diverged or was rewritten, it throws a clear `UpdateError` naming the cause and printing the exact recovery command (`git fetch --force --tags origin && git reset --hard <tag> && npm ci --omit=dev`). Regression tests in `test/update.test.ts`.

## 0.18.11 (2026-11-25)

- **Clean source tree and release bundles (removed tracked `node_modules` symlink).** Removed a tracked machine-local `node_modules` symlink that broke fresh clones and release tarball installs, and changed `.gitignore` from `node_modules/` to `node_modules` so symlinked dependency folders are always ignored.
- **Metadata and docs alignment.** Synchronized `package-lock.json` with `package.json` and updated the built-in schedule failure note in `README.md` to match 0.18.9 behavior (failed scheduled posts still report to the operator).

## 0.18.10 (2026-11-24)

- **Bounded disk hygiene for spill files, rotated session transcripts, and UltraTerm intake tables.** `sweepSpillDir` (7-day age limit, 50 MB size cap with a 1-hour floor for active turns, symlink-safe) and `sweepSessionsDir` (always preserves the newest transcript per conversation while pruning >30-day rotated transcripts and >1-hour rotated `schedule:*` runs) run on startup and hourly. UltraTerm compat now prunes completed `intake` rows older than 7 days and keeps the last 200 committed `model_selection` rows hourly, refreshes its cached `state.db` schema metadata every 5 minutes instead of querying `PRAGMA table_info` on every message, and logs prune warnings instead of swallowing errors.
- **No more leaked session listeners or scheduler timeouts.** `Brain` unsubscribes per-turn session listeners in `finally`, and `Scheduler` clears per-job timeout timers in `finally`.
- **Tighter provider-access failure matching.** Bare numbers like `"Error: processed 429 rows"` or `"line 401 had a syntax error"` no longer trigger `provider_failed`, while leading status codes (`"401 invalid api key"`), `HTTP`/`status`/`code` 401/402/429, and `invalid api key` / `authentication_error` remain classified accurately. Regression tests in `test/leaks-and-sweep.test.ts`.

## 0.18.9 (2026-11-23)

- **Failed scheduled posts still tell you.** 0.18.8 silenced every failed built-in schedule, which also hid a scheduled post that could not go out. Only housekeeping built-ins (Individuation, feedback) stay quiet now; a failed scheduled post reports its cause and its retry note again, as before 0.18.8.

## 0.18.8 (2026-11-23)

- **Housekeeping failures no longer page your chat.** A failed built-in schedule (Individuation, feedback) logs `schedule failed` with the cause and keeps `lastStatus`/`lastError` for `carl status`, `/schedules` and `carl doctor`, but delivers no failure message. Your own prompt and command schedules still report failures, and a built-in's successful output is unchanged. Live case: Individuation sent `Schedule "Individuation" failed: Claude Code is not logged in ...` into the home chat.
- **Provider login problems no longer become operator questions.** A run failure diagnosed as provider access (401/402/429, expired login or token, usage limit, unsupported model) is recorded as `provider_failed` in the shadow instead of `run_failed` and excluded from the individuation pass. The entries stay in the ledger for `/shadow` and UltraTerm; behavioural failures still reach individuation. Regression tests in `test/schedule-delivery.test.ts`, `test/provider-failure.test.ts` and `test/individuation-adopt.test.ts`.

## 0.18.7 (2026-11-23)

- **Gateway auto-update now actually fires.** The gateway's daily check was scheduled from the shared `checkedAt` timestamp, which CLI checks such as `carl update --check` and every gateway restart also refreshed; frequent checks postponed the tick indefinitely, so `update.auto` never installed anything. The gateway now keeps its own persisted next-check deadline that only it moves, and an auto-install decision no longer depends on a stale `notified` marker, so a failed attempt is retried. While runs are active the install is skipped with a named `runs active` log cause and retried in ten minutes; the existing restart-when-idle behaviour is unchanged. Regression tests in `test/auto-update.test.ts`.

## 0.18.6 (2026-11-22)

- `carl doctor` now forces a Codex credential refresh even while the saved access token still looks valid, so a rotated-away refresh token is reported instead of looking signed in.
- The outbox expiry pass keeps its in-memory queue in sync with the saved file when another gateway removes the same held reply first.

## 0.18.5 (2026-11-22)

- The remaining credential-shaped test fixture now uses a clearly non-credential placeholder. No runtime behavior changed from 0.18.4.

## 0.18.4 (2026-11-22)

- A synthetic credential-shaped string in the test suite no longer trips the release secret scan. No runtime behavior changed from 0.18.3.

## 0.18.3 (2026-11-22)

- **`carl doctor` now checks that the Codex login can actually refresh.** A saved grant whose refresh token was rotated away no longer shows as signed in; doctor names the account and asks for a new login.
- **Held Telegram replies no longer repeat the same expiry warning.** When two gateway processes share an outbox, the expired reply is removed and logged once per state change.

## 0.18.2 (2026-11-20)

- **A run longer than its own interval no longer shows as overdue.** A job that runs past its next slot (an every-20-minutes job running 40 minutes) skips that slot, as before, and its next run now moves to the following slot instead of staying in the past, where UltraTerm read it as a missed run. A scheduler that has really stopped still shows as overdue. Regression test in `test/restart-interrupt.test.ts`.

## 0.18.1 (2026-11-20)

- **A long-running schedule no longer shows as overdue in UltraTerm.** While a job ran, its next run stayed on the slot it had just started, so a 55-minute render showed "1 schedule overdue" from 15 minutes in until it finished, though it was running. A run now moves the next run to the following slot the moment it starts. Interrupted runs still run once more at the next start. Regression test in `test/restart-interrupt.test.ts`.

## 0.18.0 (2026-11-20)

- **Per-model guidance (`modelGuidance` in carl.json).** A list of `{ "match", "text" }` rules adds short system-prompt lines for models whose `provider/id` matches `match` (case-insensitive regular expression). It is added per turn for the model the turn starts on: with fallbacks configured that is the router's current pick (so a benched primary's fallback gets its own lines), and one-off runs use their own model. A switch to a fallback in the middle of a turn keeps that turn's prompt; the next turn gets the new model's lines. Carl ships no rule; a bad rule is a named config error. Tests: `test/model-guidance.test.ts`.

## 0.17.2 (2026-11-19)

- **UltraBot's coordinator writes work again after an update.** `carl update` restarts Carl in place (same process, same pid), but the start time Carl wrote for UltraTerm was taken from Node's uptime, which restarts from zero. UltraTerm compares that time with the kernel's and refused every coordinator write from UltraBot (job notes, waivers, incident resets, triage) as "headless" after any update. Carl now reads its real start time from `ps`, and a regression test covers an in-place restart.

## 0.17.1 (2026-11-19)

- **A schedule cut short by a Carl restart no longer shows as failed.** The rerun clears the old "interrupted by restart" note when it starts, and UltraTerm only gets an error for a run that actually failed, so the rail no longer reads "1 schedule failed" after an update.

## 0.17.0 (2026-11-19)

- **Local models managed by Steak Pi work as the model or a fallback.** A `local/<id>` model (with or without a LoRA adapter) is served by the manager's on-demand server; load its Pi extension through `extensions` and set `modelsPath` to the main Pi registry (README, Routing, Local models). Carl already loaded TypeScript extensions; it now also protects the whole package folder of a file extension from the agent, since the extension imports modules outside its own folder.
- **A dead or refused local server falls through to the next model.** A refused connection to a loopback address, or a `steak-pi local: REFUSED (...)` refusal (on hold, quiet day, not enough memory, another server), before any output is handled like an outage: the turn runs on the next `fallbackModels` entry, the local model is benched for 2 minutes, and the log names the cause. Remote connection errors and other unknown errors still fail with their own message.
- **A symlinked extension protects its real package**, and a TypeScript extension with no package folder is logged. Only the address right after `ECONNREFUSED` counts as loopback (a remote IPv6 address ending in `::1` does not). Any loopback provider's bare connection error counts as that server being down.
- **Verified end to end:** with a local model plus a harness LoRA adapter, `carl ask` completed a tool call on `local/<id>`; with a hold set, the reply named `REFUSED (on-hold)`; with a fallback configured, the turn answered on the fallback.
- **`carl doctor` checks local models.** For each model on the `local` provider in the chain it prints what `steak-pi local check <id>` says (fits, or the refusal); a missing `steak-pi` is a warning that names the fix.

## 0.16.7 (2026-11-18)

- **Stray reasoning tags are removed from replies before delivery.** A model that leaked a fragment such as `</think:6124c78e>` after its answer had it sent as part of the reply (the probe reply was "PONG</think:6124c78e>"). Carl now strips reasoning-tag fragments (`</think>`, `<think>...</think>` blocks and their `:ID` forms) from the final reply on every surface (Telegram, API, CLI, schedules, alerts, portal) and from the live preview. Text inside fenced code blocks and inline code is kept, so a reply that quotes the tag still reads correctly.

## 0.16.6 (2026-11-18)

- **The UltraTerm model picker refuses a model Carl cannot resolve.** Before carl.json is written, the picker checks the model exists in the registry Carl uses; an unknown model is refused with a named error and the file is left unchanged. Previously a bad model was written and stopped every reply.

## 0.16.5 (2026-11-18)

- **carl.json can name the model registry separately from the logins.** A new `modelsPath` setting reads the model catalog from the operator's main Pi registry (`~/.pi/agent/models.json`), while `auth.json` still comes from `agentDir`. A copied `models.json` in a fallback folder can no longer drift from the models the operator routes to: a stale copy used to make a routed model "not in Pi's registry". Without `modelsPath` nothing changes: the catalog is read from `agentDir/models.json` as before.

## 0.16.4 (2026-11-18)

- **An unresolvable primary model no longer stops the gateway while a fallback answers.** When `model` in carl.json is not in the model registry (for example a model removed from the operator's Pi registry after a reboot), Carl logs a named error, starts on the first fallback in `fallbackModels` that resolves, and sends the operator one alert to the home chat. It exits (code 78) only when no configured model resolves, and the error names the primary model.

## 0.16.3 (2026-11-17)

- **`carl update` gives a shared release its Node runtime link.** When a second bot on the same app folder adopted a release the first had installed without a `node` link, `carl send` from a clean environment failed with "node: not found" (exit 127) while the gateway itself kept running. The shared release now gets the link it was missing.

## 0.16.2 (2026-11-17)

- **Queue failures stay out of Telegram work groups.** Carl acknowledges the request without saying it was queued, and sends the full cause, group, title and message ids to the operator’s Telegram home chat. Replies that disclose internal failures or promise a named person will follow up are checked before sending; if a rewrite still fails the check, Carl sends a neutral acknowledgment instead.

## 0.16.1 (2026-11-15)

- **`--help` on a command prints its usage and does nothing else.** `carl update --help` used to install the latest release and restart the running gateway. Every command and nested verb (`update --rollback`, `reflect --revert`, `post schedule` and the rest) now answers `--help` or `-h` before any setup, download, file write or signal, and exits 0. A `--help` inside a message (`carl send ... "use --help"`) is still sent as text.
- An unknown command suggests the closest names.

## 0.16.0

- **The individuation pass acts on its own proposals.** Each proposal is tagged by the pass and checked by Carl. One that
  only changes Carl's own phrasing or adds a check before a claim becomes a standing procedure (`psyche/procedures.jsonl`,
  in the prompt from the next turn); the nightly report lists each with its revert command (`/reflect revert <id>` or
  `carl reflect --revert <id>`), and a reverted one is never re-adopted automatically. A proposal that touches
  permissions, money, client data, messages to other people, configuration or someone else's authority is never applied:
  it is queued for the operator (`psyche/proposals.jsonl`, `/reflect pending`). Repeats are not applied or queued twice.
  Before, proposals were only reported and nothing acted on them.
- **The pass no longer re-reports old incidents.** It read the last 40 entries of every session touched since the last
  run, so replies from days earlier were evidence again each night, and it could restate current lessons as new
  contradictions. It now reads only replies written since the last run and is told a lesson is not evidence.
- **Work status claims need a record.** Work groups get `work_status` (the jobs Carl queued: id, time, message ids). A
  reply in a work group that says work is queued, held or stopped without a job id, and without a work tool run in that
  turn, is sent back to the agent once to check and reply again; one that still fails is recorded in the shadow
  (`unverified_claim`).

## 0.15.2

- Security: the agent SDK moves from 1.0.4 to 1.5.0, which clears the `minimatch` advisory GHSA-g3hv-75wg-m249. `npm audit` reports no vulnerabilities.
- `typebox` is now a declared dependency (Carl's tools import it directly; the SDK no longer re-exports it).

## 0.15.1

- Correct cron day matching when a day field starts with a wildcard step. For example,
  `0 8 */1 * 0` now runs on Sundays, not every day. Two restricted day fields still use OR.
  Existing schedules using wildcard day steps may run less often after this fix.
- Reject interval values that overflow integer milliseconds instead of saving an unusable next-run time.
- Shorten installation instructions and clarify network access, API authentication and platform sandbox limits.

## 0.15.0

- **A group can stop the work it queued.** Add `"stopCommand": ["/abs/stop-script", ...]` to `work` and the agent gets
  a `work_stop` tool. When someone in a work group asks to stop, halt or cancel the work, Carl runs your command with
  `{chat, project, job?, all, reason, requestedBy}` as JSON on stdin and tells the group its answer: exit 0 means
  halted, any other exit means not halted and the printed text is the reason. Before, the agent had only `work_queue`,
  so a request to stop a running job could end up as a second job queued behind the first. The chat and project come
  from the conversation and config, never from the model. Without `stopCommand` nothing changes.

## 0.14.0

- **Queued work now carries the files people attached.** The JSON your work command receives has a new `files` list:
  the absolute paths of the files Carl saved for the messages named in the request (empty when there are none). Before,
  a photo or document sent with a request never reached the job. The agent is told to include the ids of messages
  that carried a file.
- **A failed run no longer shows its cause in a shared chat.** A provider's error text, such as a usage-limit notice,
  was posted into groups and member chats. Those chats now get "I could not answer that just now" and a prompt to
  resend. The cause goes to the gateway log and, as one message, to `telegram.homeChat` with the chat name and an
  excerpt of the message that failed. Your own private chat still shows `Run failed: <cause>`.

## 0.13.2

- **Chat replies no longer say which model answered.** When the primary model was at its usage limit, a Telegram reply
  ended with a note such as "(sonnet answered: terra is at its usage limit until 07:02 PM)". Group members don't need
  that. The operator still sees fallbacks in the gateway log (the `fallback` event) and in the portal's `limits`.

## 0.13.1

- **A provider content-filter refusal moves the turn to the next model instead of failing it.** A provider's input
  inspection can refuse ordinary engineering text before any output: an HTTP 400 whose error code names content
  inspection or moderation (`data_inspection_failed`, `content_policy_violation`, `content_filter` and similar). The
  router now treats that refusal as a fall-through cause, matched by the response shape only, never by provider name.
  Before output the next model answers the same turn; the refusal is not a bench, so the model is not held out for
  the next turn. After output the turn finishes on the model that started it, as for every other refusal. A bare 400
  (bad request, context length) still fails with its own named cause.

## 0.13.0

- **Plan first, pay-per-use last.** A subscription plan stops answering when it is used up, so a chain of plans alone goes quiet. Mark a pay-per-use model in `carl.json` with `"meteredFallbackModels": ["<provider>/<model>"]` (each entry must also be in `model` or `fallbackModels`; a name that is not is a config error). A turn or one-off run that moves to a marked model logs one warning per bench window of the model it replaces, and the `fallback` event carries `metered: true`, so paid use is visible. `carl doctor` warns, without failing, when no model in the chain is marked, and labels each marked model's login `(pay-per-use)`. `carl init` prints the recommended order as step 3b and writes `meteredFallbackModels: []`. No config is required: a file without the key behaves as before.

- **`carl send` cannot post to a chat this bot is not configured for.** It now applies the gateway's own check (home
  chat, allowed users, configured groups) before reading the token, with a named refusal that points to the operator's
  reporting route. A send to a group the bot is not in used to reach Telegram and fail with "chat not found".

## 0.12.4

- **Installer and update hardening.** `carl update` now works on a machine whose Node was fetched by the installer (npm finds its own Node) and on Linux systems without `/usr/bin/tar`. The installer no longer deletes a release another link uses or the rollback when you reinstall the same version, ignores a truncated download, stops on Ctrl-C, accepts a relative `CARL_HOME`, stops early on Alpine (musl) with what to install, and the Windows script handles user names with spaces and restores your environment. Release bundles build the same way on macOS and Linux.

## 0.12.3

- **A download, not just a clone.** Every release now carries `carl.tar.gz` (the 0.5 MB bundle), `install.sh` (macOS and Linux), `install.ps1` (Windows, through WSL) and `SHA256SUMS`. `curl -fsSL https://github.com/michael-berardi/carl/releases/latest/download/install.sh | sh` checks the checksum, uses your Node 22.19+ or fetches the official Node into `~/.carl/app/runtime`, installs the dependencies, proves the new copy starts, and links `carl` into `~/.local/bin`. The layout is the one `carl update` keeps, so updates and `carl update --rollback` work right after install. `scripts/build-release.sh` builds the assets; a test runs the installer against a fake release under `sh` and `dash`. Cloning still works.

## 0.12.2

- **A restart never fails a running schedule.** Stopping or restarting the gateway used to kill a running command job and record `schedule failed ... exit null`, with a failure message delivered, even though the job was healthy. Now a running command job gets a short grace (2 s) to finish on its own, then SIGTERM, then SIGKILL; whatever is still running is recorded as `interrupted by restart (<signal>)`, which is not an error and delivers nothing. A job found interrupted at the next start (including one left `running` by a hard kill) runs once more right away if it began within the last 12 hours and was not itself a rerun; otherwise it waits for its next slot. The job's own lock files still decide whether it may start. Prompt and built-in jobs aborted by the shutdown are treated the same way. Scheduled posts keep their own retry rules (a click that started is never repeated). A command killed by a signal reports `killed by signal SIGTERM`, never `exit null`. No config change.

## 0.12.1

- **Every model call follows the fallback chain.** One-off runs (the nightly individuation, conversation titles, any side call) used to call their model directly, so a usage-limit refusal failed the run even when chat turns fell back fine. They now behave like a turn: a usage limit, quota, credit or 5xx refusal before any output benches that model for its cooldown, logs `primary model unavailable; retrying the one-off run on the next model in the fallback chain`, and repeats on the next configured model. A model already benched is skipped up front. As for turns on a model picked by hand, a call whose model is not part of `model` + `fallbackModels` has no fallback and fails with the provider's own words, as does any call when no fallback is configured. No config change.

## 0.12.0

- **Voice notes, transcribed locally with UltraVox (optional).** Set `"ultravox": {"enabled": true}` and Telegram voice notes and audio files, and Slack and Discord audio attachments, are transcribed on your Mac by the UltraVox app and reach the agent as `[voice note] <text>`. Off by default; nothing changes without it. UltraVox's own custom dictionary is applied (plus `ultravox.dictionary`, an optional extra word list), `ultravox.model` picks `v2` or `v3`, and `ultravox.app` points at an install in another folder. It runs inside the shell sandbox, one file at a time, with a 120 s limit; when it fails, the note names the cause. `carl doctor` reports the control program, version and model, and `carl setup` offers it (default No) only where UltraVox is installed. Setting both `ultravox` and `stt` is a config error. Needs UltraVox 0.13 or newer.

## 0.11.4

- **Neutral, in one line.** The README now reads: Carl is a neutral tool, with no preferred model, harness or ideology. You give it its values.

## 0.11.3

- **Neutral, said plainly.** The README states it in two words: Carl is ideologically neutral, and favors no model, provider, platform or company. The starter `self.md` is unchanged from 0.11.2.

## 0.11.2

- **Neutral, stated in full.** Carl's neutrality covers more than models: it takes no side in politics, religion or ideology, and none between nations or governments. The README now says so, the starter `self.md` adds nations and governments to the contested questions it stays neutral on (an existing `self.md` is yours and is not changed), and a test keeps the README wording complete.

## 0.11.1

- **Claude keeps working after an update.** Restarting in place after `carl update` could leave the private link to `claude` pointing at itself, so every Claude call and scheduled job failed with "Claude Code is not installed" until the next full restart. Carl now links each program to its real file and keeps your original PATH across the restart.

## 0.11.0

- **Feedback intake.** Optional feed polling requires `work.command` and `work.sandboxed: true` (the operator must ensure sandboxing). The command receives email and context; queue commands should deduplicate on feedbackId + source. Successfully queued items are acknowledged.

## 0.10.1

- **Principles.** The README now opens with what Carl stands for: private (everything stays on your machine, nothing is sent to us), free (MIT, no paid tier) and neutral (no favored model, provider or company, and no political, religious or ideological view of its own). A test keeps them in the README.
- **Neutral by default.** The starter `self.md` adds: on contested questions of politics, religion and ideology, give each main view its strongest fair case, keep facts as facts, and leave the judgment to the operator. An existing `self.md` is yours and is not changed.

## 0.10.0

- **Carl updates itself.** It checks its GitHub releases once a day and tells you in the Telegram home chat when a new one is out (once per version), and `carl status`, `carl doctor` and the web app show it too. Send `/update` or run `carl update` to install it: the release is unpacked beside the current one, its dependencies are installed and loaded, and it must start before Carl switches to it. The gateway then restarts on it as soon as nothing is running, keeping its pid. `carl update --check` only checks; `carl update --rollback` goes back to the previous release (one is kept; older unused release folders are removed). A git checkout updates by fast-forwarding to the release tag. Set `"update": {"auto": true}` to install without asking, or `"update": {"check": false}` to never check.
- **Private by default.** Carl sends nothing to us: no analytics, crash reports or usage data. The Pi SDK now runs offline (no version checks, install reports or model-catalog fetches) and adds no attribution headers to provider requests. Claude Code runs with telemetry, error reporting, surveys and nonessential traffic off. The only request Carl makes on its own is the daily release check, which sends nothing about you; `CARL_OFFLINE=1` turns that off too. A Privacy section in the README lists every connection. **Upgrading:** an `npm:` or `git:` extension that is not installed yet is no longer downloaded at start; install it once with `PI_OFFLINE=0`.
- **`carl setup`.** A guided first run: pick Telegram, Slack, Discord or the web app; for Telegram, paste the BotFather token and send your bot a message, and Carl records who you are. Tokens and a generated API key go into `~/.carl/.env` (mode 600). It then helps you choose a model and runs `carl doctor`. `carl init` in a terminal runs it too; re-running fills in only what is missing.
- **Files both ways on every channel.** The agent's `send_message` takes a `file` and a `here` target: images and documents go back into the same Telegram chat or topic, Slack thread or Discord channel (photos fall back to documents when Telegram refuses them). Files are read under the agent's sandbox, so it cannot send Carl's secrets. Slack and Discord now receive files and images like Telegram does (20 MB cap; saved privately under `media/`).
- **Discord threads and Slack threads** keep their own conversations, and replies stay in them. `carl doctor` checks Slack and Discord tokens.
## 0.9.4

- **Clear login guidance before choosing a model.** `carl doctor` skips the primary login check when no model is set, instead of reporting an empty provider and an unusable login command. Configured fallback providers are still checked by name.

## 0.9.3

- **A plan that cannot run the model moves the work on.** When the provider refuses the model for the signed-in account's plan (for example a paid login that lapsed to a free plan: "model is not supported when using ... with a ... account"), the next model in `fallbackModels` answers instead of the run failing, and the refused model is benched for 6 hours. Before, the gateway stopped on every message.

## 0.9.2

- **The browser relay is closed whenever `post.browser` is set, with or without `post.accounts`.** The sandbox denies (control folders, descriptors and their `runtime_root`, `socketPattern`, local port 9222) and the shell `commandPattern` hardline no longer wait for an account. **Upgrading:** an agent shell that used the relay with no accounts configured now loses it.
- **Honest cards.** A card raised through `carl post` reads `Asked by: API (carl post)` (it is a key holder, not necessarily you), the deny cool-down now covers API-raised cards too, and `POST NOW` shows when the dry run is skipped. A slot set through the API now notifies you like an agent's. The restart error names a restart as a cause of a void approval.
- `carl post` makes a draft path absolute against your folder; a bad `post.browser.socketPattern` / `commandPattern` fails at config load; a live `readOnlyHint: false` overrides a cached `true`; approval sentences drop a qualifier word ("add a job", not "add a team job"); README and POSTING.md corrected (restarts, the key, who can force a slot).
- The neutrality test also scans `bin/`, `scripts/`, `.mjs` and `.html` for `overseer`, `coordinator_`, `coordinator-` and `ut-coordinator`. The launcher no longer names any: `CARL_PASS_ENV` (space- or comma-separated variable names, default empty) lists extra variables it passes through; credential-looking names never pass.

## 0.9.1

- **Carl names no coordinator.** No server or tool name of any one coordinator is hardcoded any more. A trusted MCP server's tool runs without asking when its listing carried `readOnlyHint: true` (read from the live listing, and cached in `state/mcp-readonly.json`) or when you list it in the new `guard.readOnlyTools` (`["server/tool", ...]`); everything else asks as before. The browser relay's folders, descriptors, environment overrides, socket-name pattern and shell-command pattern come from the new `post.browser` config (empty by default: Carl closes nothing it was not told about), and `post.accounts.<key>.session.command` is now required. `ultraterm.overseerBin` is now `ultraterm.controlBin` (optional; decision buttons and account ordering need it), and files its helpers keep secret go in `ultraterm.secretFiles`. **Upgrading:** set these in `carl.json` (see `docs/POSTING.md`, "Keeping the browser relay out of the agent's reach"); the neutrality test now fails on any `overseer` or `coordinator_` literal in `src/`.
- **A post guard that does not depend on which tools are auto-allowed.** Posting no longer turns off because of `guard.allowTools`, `guard.operatorTools` or a work queue; those checks (and `postingBlockedReason`) are gone. Instead the act of posting needs your live Telegram press: the approval key lives only in the running gateway's memory (generated at start, never on disk; the key file and its sandbox deny are gone); every click (`now`, a scheduled fire, `clear-pending`, `record-live`) runs inside the gateway after a card press verified in that process; and `carl post` is only a client of the gateway's API (`POST /carl/post`, 127.0.0.1, `CARL_API_KEY`) that raises the card, so a worker running `carl post now` can only request one. `carl post now` is new as a card (`POST NOW`). An approval is good for 24 hours and one post attempt, and a gateway restart voids every approval and dry-run record (approve and dry-run again); a scheduled slot posts from the approval the gateway holds until the slot. `carl post schedule` refuses a slot after the approval expires. What remains is documented: a same-user process could drive the browser relay directly, outside Carl; the X account's own session is the boundary.

## 0.9.0

- **Post primitive.** `carl post dry-run | approve | now | schedule | clear-pending | record-live | status` publishes a post or thread from a Markdown draft, through one adapter contract per platform (`src/post/types.ts`, `src/post/registry.ts`). X is the first adapter, driven through an owned `overseer-browser` session. Accounts live only in `carl.json` (`post.accounts`); shipped code names none. See `docs/POSTING.md`.
- **Posting is off by default** and stays off while it could be walked around: with `post.accounts` set, every `guard.allowTools` and `guard.operatorTools` entry must match only tools that are verifiably read-only (the built-in read list, or a trusted server's `readOnlyHint: true`), and an entry that could match a future tool name (`.*`, `^overseer/coordinator_.*`) or any terminal-typing or worker-starting tool keeps posting off. A work queue whose jobs may run unsandboxed does too. `carl post status` says exactly why.
- **Your approval, on your channel.** `approve`, `clear-pending` and `record-live` only create a card in the Telegram home chat showing the exact parts, account, profile and text hash; the action runs only when a user in `telegram.allowFrom` presses Allow on that card. The approval is a keyed MAC over the text, account, profile and draft path, separate from the dry-run hash, so an edited, moved or copied draft needs fresh approval. The agent can ask for a card, never answer one.
- **Never two posts.** A write-ahead record (draft plus a state ledger, fsynced) is written before every click; any failure after a click is final and never retried; a rerun only looks for the pending part and records it when found. Before clicking, text already live after approval is refused. A post counts only when its whole text matches and X created it after approval and after the previous part.
- **Durable scheduling.** A one-time `post` schedule job fires at its slot and skips a slot missed by more than `post.missedWindowMinutes` (180), saying so. The agent may give an approved draft its first slot only at least 15 minutes out, and only if you are told; it cannot run, resume, remove or pause a post job.
- **Sandbox.** With posting configured, the agent's shell cannot reach the browser relay's socket, its runtime folders, the approval key or the local debug port.
- **Unattended reads.** The built-in read-only list matches the current `coordinator_` tool names, so unattended runs are no longer refused `coordinator_job_list` and similar reads.
