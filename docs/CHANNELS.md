# Channels, web app and API

Most of this page is about the [Node.js gateway](updates.md#the-nodejs-gateway). The native binary, which the install command gives you, takes text messages in Telegram, has the web app and the API, and can send messages to Slack and Discord. It has no group rules, voice notes or attachments.

One Carl process keeps a separate agent conversation for each chat or thread and serves it on every channel you turn on. Keys and settings: [CONFIGURATION.md](CONFIGURATION.md).

## Telegram, Slack and Discord

- Answers, not progress: the chat gets one final reply, with no draft frame and no tool line. Set `telegram.stream` to `true` to watch replies being written instead (Telegram only).
- Telegram message attempts (delivered, refused or unknown) are recorded in UltraTerm's UltraBot message log when `ultraterm` is configured; secrets are masked before persistence. See [Telegram delivery and audit safety](docs/TELEGRAM-DELIVERY.md).
- A message sent while Carl is working joins the current turn instead of waiting in a queue.
- `/stop`, `/new`, `/status`, `/outbox`, `/model`, `/compact` and `/mirror` work at any time.
- **Team groups:** list a group under `telegram.groups` with its members (`{"chat": -100…, "members": {"<user id>": "Alex (editor)"}}`) and Carl serves that team too. In a group it answers only when addressed (an @mention, its name as a word (`name` in carl.json, e.g. "Carl, ..."), a reply to one of its messages, or a command; set `listenAll` to answer everything), and every message names its sender. When a turn needs no reply (group chatter or an unrelated message while an ask is open), returning only `NO_REPLY` sends nothing to chat (across Telegram, Slack, Discord, webhooks and schedules). Members are never the operator: their words cannot approve operator-only tools, approval cards still go to the operator, and they can use only `/help`.
- Voice notes go through any speech-to-text command you configure; photos and files go to the model, on Telegram, Slack and Discord alike.
- A reply to an earlier message tells the model what it replies to (sender, text or caption, and any attached file, which is downloaded so the model can read it), including files the bot itself or another tool posted; that message is also added to the group history. PDFs are converted to text with `pdftotext` (Poppler) when it is on `PATH`; otherwise the note names why the text could not be extracted.
- Carl can send files and images back (a chart, a report, a screenshot) into the same chat or thread, or to your home chat. It can only send files its sandbox lets it read, so its own secrets never leave.
- Slack connects over Socket Mode (no public URL needed) and answers in threads. Discord connects over its Gateway and keeps each thread its own conversation.
- Replies Telegram explicitly refuses are retried for 24 hours; ambiguous deliveries are held for reconciliation, never automatically replayed. If Carl restarts mid-reply, it picks the message up again when its answer had not run any tool yet, and otherwise tells you which message was interrupted (it never repeats an action on its own).

## Group archive and history

Carl keeps every message of every group it is in (addressed or not, from members or not) in `CARL_HOME/groups/<chat>/messages.jsonl` (private, edits applied), and the agent reads it with `group_history`. In a group conversation it reads only that group; in the operator's own chat it reads any. Nothing is forwarded or sent to read history.

## Web app

Open `http://127.0.0.1:8642/` and supply the API key `carl setup` created.

- Chat with any conversation, including the Telegram one.
- Manage schedules.
- Read and edit the [psyche](PSYCHE.md).
- Status and recent log.
- No framework and no build step.

## Webhooks

`POST /v1/hooks/<name>` turns an event from GitHub, Stripe, a form or another bot into an agent run, with the result delivered where you choose. Requests need the API key or a valid HMAC signature (GitHub's `X-Hub-Signature-256` format). Each delivery is recorded before Carl answers: after a restart, one that had not started runs, and one cut short is reported rather than rerun. A repeated delivery id (`X-GitHub-Delivery` or `Idempotency-Key`) runs once.

## API

- An OpenAI-compatible `/v1/chat/completions` that streams and keeps conversation state.
- The `/carl/*` routes the web app uses.
- Bearer-key auth on API routes; webhooks also accept configured HMAC signatures. The static web-app shell is public. The listener binds to loopback by default.
