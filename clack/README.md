# carl-clack

A native build of Carl's gateway core, written in Clack 0.3.0.
One small executable, no Node at run time.

Like Carl itself, it is **private, free and neutral**: it ships no model or provider choice,
no fallback chain, no names and no telemetry. The only network endpoints it contacts are the
Telegram Bot API (when you turn that on) and whatever your Gauss runner talks to.

## Build and test

```sh
~/.local/bin/clack build --release -o clack/build/carl-clack clack
bash clack/tests/test_carl_clack.sh     # build, unit tests, contract verification, e2e, benchmarks
```

The test script starts the gateway on a free loopback port with a stand-in runner
(`tests/mock_gauss.sh`) and a stand-in Bot API (`tests/mock_telegram.py`). It never touches
your real config, state or network.

## Commands

```
carl-clack --version | --help
carl-clack doctor [--json]
carl-clack policy check <command>
carl-clack prompt <text>
carl-clack gateway [--host 127.0.0.1] [--port 8787] [--telegram] [--once]
```

- `doctor` checks the Clack runtime, the Gauss binary, config and state directories, whether a
  Telegram token is present (it is never printed) and whether the API bind is safe.
- `policy check` prints `{"decision","reason","risk"}`.
- `prompt` runs one prompt through the Gauss runner.
- `gateway` serves the HTTP API. `--telegram` adds Bot API long polling. `--once` serves a
  single HTTP request, or with `--telegram` handles the waiting updates, then exits.

## Configuration

Everything is set by the operator, through the environment:

| Variable | Meaning |
| --- | --- |
| `CARL_API_TOKEN` | When set, every `/v1` route needs `Authorization: Bearer <token>` |
| `CARL_HOST`, `CARL_PORT` | Bind address and port (default `127.0.0.1`, `8787`) |
| `CARL_GAUSS_BIN` | Runner binary; otherwise `gauss-clack`, then `gauss`, on `PATH` |
| `CARL_PROVIDER`, `CARL_MODEL` | Passed to the runner as `--provider` / `--model` when set |
| `CARL_GAUSS_ARGS` | Extra runner arguments, space separated |
| `CARL_GAUSS_TIMEOUT_MS` | Runner timeout (default 300000) |
| `CARL_CONFIG` | Config file (default `~/.carl/carl.json`); top-level `provider` and `model` strings are read |
| `CARL_STATE_DIR` | State directory (default `~/.carl/clack-state`) |
| `CARL_TELEGRAM_BOT_TOKEN` | Bot token, needed for `--telegram` |
| `CARL_TELEGRAM_API_BASE` | Bot API base URL (default `https://api.telegram.org`) |
| `CARL_ALLOWED_CHAT_IDS` | Comma-separated chat ids. Strict: an empty list allows nobody |
| `CARL_APPROVAL_TTL_SECS` | Approval lifetime, clamped to 10..3600 (default 300) |
| `CARL_RUN_TIMEOUT_MS` | Timeout for an approved command (default 30000) |
| `CARL_WORKDIR` | Working directory for the runner and for approved commands |

There is no default model. If neither the request, the environment nor the config file names
one, no `--model` flag is passed and the runner uses its own configuration.

## HTTP API

| Route | Purpose |
| --- | --- |
| `GET /health` | Status, version, uptime, pending approvals (no auth) |
| `POST /v1/chat/completions` | OpenAI-compatible; forwards the messages to the Gauss runner |
| `POST /v1/policy/check` | `{"command"}` to `{"decision","reason","risk"}` |
| `POST /v1/approvals/request` | `{"chat_id","command","ttl_secs"?}` to an approval id and token |
| `POST /v1/approvals/decide` | `{"approval_id","chat_id","token","decision"}`; `approve` runs the command |

The gateway binds `127.0.0.1` unless you pass `--host`, and refuses any non-loopback bind when
`CARL_API_TOKEN` is not set. The bearer check compares SHA-256 digests in constant time.

## Tap to approve

The policy guard (`src/policy.cl`) puts every command in one of three classes:

- **allow**: read-only and on a short allowlist (`ls`, `cat`, `git status`, ...)
- **confirm**: everything else, including anything unknown; needs a tap
- **deny**: catastrophic shapes that can never be approved: recursive deletes of root, home or
  system paths, disk formats and raw-device writes, credential material combined with a network
  sink, remote content piped into an interpreter

The classifier is conservative on purpose. It does not interpret shell quoting, so a dangerous
pattern inside a quoted string is still treated as dangerous.

Over Telegram, `/run <command>` always posts an approval card with **Approve** / **Deny**
buttons (`approve:<id>` / `deny:<id>`), even for an `allow` command, because the request came
from a chat. A `deny` command gets a refusal and no card.

An approval token is `sha256` over the install secret, the approval id, the chat id, the expiry
and the command (`src/approvals.cl`). A decision is accepted only when:

1. the stored record still matches its own token (an edited record is refused),
2. the chat matches the one that asked,
3. the token matches,
4. the approval has not expired,
5. the record can be moved out of `approvals/pending/`. That rename is atomic, so one token is
   consumed exactly once, even with concurrent callers.

Failed attempts consume nothing. Before an approved command runs, policy is checked again, the
gateway's own secrets are removed from the child environment, and the run is time-limited.

TTL bounds are Clack contracts (`clamp_ttl`, `expiry`, `remaining_secs`); `clack verify --strict`
proves them.

## Limits

- This is the gateway core (policy, approvals, Telegram, HTTP API, runner), not every feature
  of the Node build.
- `stream: true` on chat completions returns the finished reply as a single SSE chunk.
- Clack's `std::net` has no read timeout yet, so a client that connects and stays silent holds
  one of the worker threads (`CARL_WORKERS`, default 8). Keep the gateway on loopback or behind
  a proxy that enforces timeouts.
- Requests larger than 1 MiB are refused with 413.
