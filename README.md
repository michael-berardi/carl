# Carl

Carl lets you message your AI agent from your phone and approve risky commands with a tap.

[Website](https://paretocybernetics.com/projects/carl/) · [Guides](#guides) · [Releases](https://github.com/michael-berardi/carl/releases) · [Changelog](CHANGELOG.md)

A coding agent usually sits in a terminal, so when you walk away from your desk, you lose touch with it. Carl keeps it within reach. It runs on your own Mac. You write to it in Telegram or on a web page, and it does the work with the AI model you choose.

Before it deletes a folder, pushes code or deploys, it shows you the command and waits for **Run once** or **Deny**.

## Install

You need macOS 14 or newer on Apple silicon. The first line installs [Gauss](https://github.com/michael-berardi/gauss), the coding agent that Carl puts to work:

```sh
curl -fsSL https://github.com/michael-berardi/gauss/releases/latest/download/install.sh | sh
curl -fsSL https://github.com/michael-berardi/carl/releases/latest/download/install.sh | sh
```

If your terminal does not find `carl` afterwards, add `~/.local/bin` to your PATH.

## First use

Choose a provider and a model, and check that everything works. This example uses your Claude Code login; put the name of a Claude model in place of MODEL:

```sh
carl setup --provider claude-code --model MODEL
carl doctor
carl gateway
```

Now open `http://127.0.0.1:8642` in a browser. It asks for a key, which setup saved in `~/.carl/.env`.

To use Telegram, make a bot with [@BotFather](https://t.me/BotFather) and add two lines to that same file:

```sh
CARL_TELEGRAM_BOT_TOKEN=TOKEN_FROM_BOTFATHER
CARL_ALLOWED_CHAT_IDS=YOUR_CHAT_NUMBER
```

Stop Carl with Ctrl-C, start it with `carl gateway --telegram` and write to your bot. Carl answers only the chats you list. If yours is not listed yet, the terminal shows its number.

## What it does

- **Asks first.** Ordinary commands run at once. Deleting folders, pushing code and deploying wait for your answer. The worst commands, such as wiping a disk, never run.
- **Uses your model.** Use a login you already have, an API key, or a model on your own computer.
- **Works on a schedule.** Carl can run a job every few minutes, hours or days. Nobody is there to approve, so an agent on a schedule cannot run risky commands. A command you schedule yourself runs without asking.

An [older Node.js version](docs/updates.md#the-nodejs-gateway) can do more: lessons from its mistakes, voice notes, photos and files, conversations in Slack and Discord, team groups, and a second model for when the first one fails.

## Before you use it

Approval is a check, not a sandbox. A command that runs has your full permissions, and Carl cannot see what a script does inside. In a Telegram group you allow, any member can approve. Read [Safety](docs/SAFETY.md) before you give an agent access to important files.

## Principles

Carl is private, free and neutral.

- **Private.** Your messages and settings stay on your Mac, except what you send to the services you connect.
- **Free.** There is no paid version. You pay your model provider directly.
- **Neutral.** Carl favors no model, harness or ideology. You give it its values.

## Privacy

- No telemetry, analytics or install ID. Messages go only to the services and models you connect.
- Carl looks for a new version when you ask. The Node.js version also checks once a day; `CARL_NO_UPDATE_CHECK=1` stops that.
- Settings and conversations are in `~/.carl`, which only you can read. Gauss keeps its own record of each session, and the web page keeps its key in your browser.
- [PRIVACY.md](PRIVACY.md) lists every request and file.

## Guides

[Safety](docs/SAFETY.md) · [Settings](docs/CONFIGURATION.md) · [Models](docs/MODELS.md) · [Schedules](docs/SCHEDULES.md) · [How Carl learns](docs/PSYCHE.md) · [Updates](docs/updates.md)

For the Node.js version: [chat apps](docs/CHANNELS.md) · [extensions](docs/MODULES.md) · [social posts](docs/POSTING.md) · [Telegram delivery](docs/TELEGRAM-DELIVERY.md)

[Build it yourself](clack/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## License

[MIT](LICENSE). Carl is part of [Pareto Cybernetics](https://paretocybernetics.com/projects/carl/).
