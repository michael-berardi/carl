# Channels, web app and API

`carl gateway` serves the web app and API; add `--telegram` for Telegram.

## Telegram

Carl takes text messages from the chats in `CARL_ALLOWED_CHAT_IDS` and nobody else. An empty list allows nobody. Commands: `/run <command>`, `/policy <command>`, `/stop`, `/help`.

## Slack and Discord

Sending only: `carl send -t slack:<channel> <text>` or `discord:<channel>`, with `CARL_SLACK_BOT_TOKEN` or `CARL_SLACK_WEBHOOK_URL`, and `CARL_DISCORD_BOT_TOKEN` or `CARL_DISCORD_WEBHOOK_URL`.

## Web app

Open `http://127.0.0.1:8642/` and supply the API key `carl setup` saved. Chat, approve commands, manage schedules, edit the [psyche](PSYCHE.md) and see status.

## API

An OpenAI-compatible `/v1/chat/completions`, plus `/v1/status`, `/v1/schedules`, `/v1/policy/check` and `/v1/approvals/*`. Bearer-key auth; the static web app is public. The listener binds to loopback by default.
