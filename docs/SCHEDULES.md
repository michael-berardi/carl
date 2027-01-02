# Schedules

Manage them in the web app or with:

```sh
carl schedules list
carl schedules add <name> <when> <prompt>
carl schedules run <id-or-name>
carl schedules pause <id-or-name>
carl schedules resume <id-or-name>
carl schedules remove <id>
carl schedules audit
```

`<when>` is an interval such as `every 30m`, `2h` or `1d` (10 seconds to 30 days) or a 5-field local-time cron expression (including `@hourly`, `@daily`, `@weekly`, `@monthly`). A schedule runs a prompt, or a command you wrote with `--command`.

Schedules run while the gateway runs. Carl records each run in `~/.carl/schedules.json` and logs failures to `~/.carl/logs/schedule-errors.log`. Nobody is there to approve, so an agent on a schedule cannot run risky commands. A command you schedule yourself runs without asking.

## Automatic retries and failure triage

When an enabled schedule fails, Carl automatically retries it on a bounded exponential backoff (`1m`, `2m`, `5m`, `10m`, `15m`, capped at the job's normal interval) for up to `maxRetries` consecutive failures (default `5`, overridable per job or via `CARL_SCHED_MAX_RETRIES`). Once fast retries are exhausted or a scheduled tick is deferred by `deferUnless`, Carl clears `retrying` so clients escalate honestly to `failed` instead of appearing stuck retrying, while continuing scheduled/hourly recovery checks until a run succeeds. Explicit manual runs (`carl schedules run` or `POST /api/jobs/:id/run`) bypass `deferUnless` so operators and repair workflows can verify and clear failure state immediately. Pre-existing failed schedules within their fast-retry budget enter automatic retry mode on gateway startup, while stale `retrying` flags on deferred or retry-exhausted schedules are cleared automatically.

The `/api/jobs` endpoint exposes `retrying`, `retry_at`, `retrying_since`, and `last_triage_at` (and `/carl/schedules` exposes `retrying`, `retryAt`, `retryingSince`, and `lastTriageAt`) so clients can show active retry progress instead of a stuck failure. Transient first and second failures retry quietly without spamming chat; persistent failures notify on streak 3 and every 12 retries thereafter, and send a recovery line once the schedule succeeds again.

To automatically diagnose and repair persistent failures, add an optional `hooks["schedule-failure"]` entry in `carl.json` with a `prompt` (using `{{payload}}`), optional `deliver` (default `"none"`), `afterFailures` (default `2`), and `cooldownMinutes` (default `60`). When a failing enabled schedule reaches `afterFailures` inside the running gateway, Carl invokes the hook asynchronously with the structured failure payload.
