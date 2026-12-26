# Carl

Your coding agent, in your pocket — with one-tap approval before anything risky runs.

**Message your agent from Telegram or the web while it works on your Mac.** Every shell command is parsed and judged across bash and zsh before execution, with fail-closed approval for risky actions and hard blocks on catastrophic ones.

[Website](https://paretocybernetics.com/projects/carl/) · [Safety Model](docs/SAFETY.md) · [Configuration](docs/CONFIGURATION.md) · [Schedules](docs/SCHEDULES.md) · [Releases](https://github.com/michael-berardi/carl/releases) · [Changelog](CHANGELOG.md)

Start a task from your phone, check its progress, and approve a deploy without returning to your desk. Carl runs on your Mac as a private local gateway connecting Telegram or a web UI to [Gauss](https://github.com/michael-berardi/gauss), using the AI subscriptions or local models you already pay for.

## Three-tier command guard (fail-closed)

Every shell command — including commands spawned by subagents or wrapped in `env`, `xargs`, `find -exec`, or `ssh` — is parsed across bash 3.2, modern bash, and zsh readings before execution ([Safety Model](docs/SAFETY.md)):

| Tier | What matches | What Carl does |
|---|---|---|
| **Runs immediately** | Reads, searches, builds, tests, normal file edits, `git commit` | Executes without interrupting your flow |
| **Tap to approve** | Recursive/forced deletes, `git push`, `git reset --hard`, deploys, credential reads, obfuscated `eval` / `sh -c` | Pauses and sends **Run once** / **Deny** (5-min TTL) |
| **Hard-blocked** | `sudo`, root/home wipes, disk formatting, force-push to `main`/`master`, `curl \| sh`, credential uploads | Refused unconditionally — nobody can approve |

## Why Carl

- **Keep shipping away from your desk:** Start tasks, inspect results, and approve deploys straight from Telegram or Carl's browser UI while your code stays on your Mac.
- **Zero lock-in, zero subscription fee:** Uses your existing Claude Code, ChatGPT/Codex, or Antigravity login, direct API keys, or local models. Carl has no paid tier and no hosted cloud.
- **Unattended scheduled jobs with guardrails:** Run recurring tasks every few minutes, hours, or days — prompt schedules automatically block any command that requires approval. [Schedules guide](docs/SCHEDULES.md)
- **Strict mode and custom policy rules:** Add your own `guard.hardline` and `guard.dangerous` patterns, or flip `"mode": "strict"` so only read-only commands run without approval. [Configuration](docs/CONFIGURATION.md)
- **Secrets stripped from child environments:** Carl's own tokens and approval secrets are scrubbed before Gauss or any shell command starts.

## Install

Requires macOS 14+ on Apple silicon. Installs [Gauss](https://github.com/michael-berardi/gauss) and the native `carl` binary into `~/.local/bin`:

```sh
curl -fsSL https://github.com/michael-berardi/gauss/releases/latest/download/install.sh | sh
curl -fsSL https://github.com/michael-berardi/carl/releases/latest/download/install.sh | sh
```

Add `~/.local/bin` to your `PATH` if `carl` is not found immediately.

## First use

Configure your provider and model (for example, your Claude Code login), verify setup, and start the local web gateway:

```sh
carl setup --provider claude-code --model MODEL
carl doctor
carl gateway
```

Open `http://127.0.0.1:8642` and paste the access key saved in `~/.carl/.env`.

To enable Telegram, create a bot via [@BotFather](https://t.me/BotFather), add these two lines to `~/.carl/.env`, and run `carl gateway --telegram`:

```sh
CARL_TELEGRAM_BOT_TOKEN=TOKEN_FROM_BOTFATHER
CARL_ALLOWED_CHAT_IDS=YOUR_CHAT_NUMBER
```

Carl answers only chat IDs you explicitly allowlist.

## Compatibility and limitations

- Command guarding is a fail-closed tripwire against mistakes and prompt injection, not an OS security sandbox — approved commands run with your user permissions, and the guard cannot inspect the internals of arbitrary scripts like `npm test`. In an allowlisted Telegram group, any group member can tap approve. Read [Safety](docs/SAFETY.md).
- Need Slack/Discord, voice notes, photo attachments, or macOS Seatbelt sandboxing? See the [Node.js gateway](docs/updates.md#the-nodejs-gateway) and [Guides](docs/CHANNELS.md).
- Additional docs: [Models](docs/MODELS.md) · [How Carl learns](docs/PSYCHE.md) · [Build from source](clack/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md).

## Privacy

- Zero telemetry, zero analytics, zero install IDs — messages go strictly to the model providers and chat channels you configure.
- The native binary checks for updates only when you invoke it (Node.js gateway checks at most once daily; disable via `CARL_NO_UPDATE_CHECK=1`).
- Config and chat logs stay local in `~/.carl` (owner-readable only); full details are in [PRIVACY.md](PRIVACY.md).

## License

[MIT](LICENSE). Built at [Pareto Cybernetics](https://paretocybernetics.com/projects/carl/).
