# Carl

Carl lets you message your AI agents from your phone and approve risky commands with a tap.

[Website](https://paretocybernetics.com/projects/carl/) · [Guides](#guides) · [Releases](https://github.com/michael-berardi/carl/releases) · [Changelog](CHANGELOG.md)

It runs on your own Mac and connects your agents to Telegram, Slack, Discord and a web page. Ask what they are doing, tell them what to do next, and choose **Run once** or **Deny** before anything risky happens.

## Install

You need macOS 14 or newer on Apple silicon.

```sh
curl -fsSL https://github.com/michael-berardi/carl/releases/latest/download/install.sh | sh
carl setup
carl gateway
```

Setup asks which chat app and which model to use, then checks that both work. In Telegram, you message your bot once so that it knows who you are. It answers nobody else unless you allow it.

## First use

Message your bot, or open `http://127.0.0.1:8642` in a browser and enter the key that setup made. Send `/status` to see what Carl is doing, `/stop` to stop it, and `/new` to start over.

## What it does

- **Works in your chats.** Send text, voice notes, photos, files and PDFs. In a team group, Carl answers only when someone addresses it.
- **Asks first.** Ordinary commands run at once. Deleting folders, pushing code and deploying wait for your tap. The worst commands, such as wiping a disk, never run.
- **Uses your model.** Sign in with Claude Code or Codex, add an API key, or run a model on your own computer. You can add a second model for when the first one cannot answer.
- **Works on a schedule.** Carl can run jobs at set times and tells you when one spends money for nothing.
- **Learns from mistakes.** It keeps notes on what went wrong and suggests lessons. You approve or undo them.

## Before you use it

Approval is a check, not a sandbox. A command that runs has your full permissions, and Carl cannot see what a script does inside. Read [Safety](docs/SAFETY.md) before you give an agent access to important files.

## Principles

Carl is private, free and neutral.

- **Private.** Your messages and settings stay on your Mac, except what you send to the services you connect.
- **Free.** There is no paid version. You pay your model provider directly.
- **Neutral.** Carl favors no model, harness or ideology. You give it its values.

## Privacy

- No telemetry, analytics or install ID.
- Messages go only to the chat apps, model providers and tools you connect.
- Carl looks for a new version when you ask. The older Node.js version also checks once a day; `CARL_NO_UPDATE_CHECK=1` stops that.
- Everything Carl saves is in one folder, `~/.carl`, that only you can read.
- [PRIVACY.md](PRIVACY.md) lists every request and file.

## Guides

- [Chat apps and the web page](docs/CHANNELS.md)
- [Settings and commands](docs/CONFIGURATION.md)
- [Models](docs/MODELS.md)
- [Schedules](docs/SCHEDULES.md)
- [Safety](docs/SAFETY.md)
- [How Carl learns](docs/PSYCHE.md)
- [Extensions](docs/MODULES.md)
- [Social posts](docs/POSTING.md)
- [Updates](docs/updates.md)
- [Telegram delivery](docs/TELEGRAM-DELIVERY.md)
- [Building and contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE). Carl runs on [Gauss](https://github.com/michael-berardi/gauss) and is part of [Pareto Cybernetics](https://paretocybernetics.com/projects/carl/).
