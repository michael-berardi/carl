<h1 align="center">Carl</h1>

<p align="center"><b>Message your AI agents. Approve the risky part with a tap.</b></p>

<p align="center">
  <a href="https://github.com/michael-berardi/carl/releases/latest"><img src="https://img.shields.io/github/v/release/michael-berardi/carl?style=flat-square&label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/runtime-Clack%20Native%20%C2%B7%20Zero%20Node-111827?style=flat-square" alt="Clack Native · Zero Node">
  <img src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Apple%20silicon-555?style=flat-square" alt="macOS on Apple silicon">
</p>

<p align="center">
  <a href="https://paretocybernetics.com/projects/carl/">Website</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="https://github.com/michael-berardi/carl/releases/latest">Download</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="PRIVACY.md">Privacy</a> ·
  <a href="SECURITY.md">Security</a>
</p>

Carl is a bot gateway for people who run AI agents. One process on your own machine connects them to Telegram, Slack, Discord, a web app, an OpenAI-compatible API and a scheduler. Ask what they are doing from your phone, tell them what to do next, and tap **Run once** or **Deny** before anything risky runs.

<table>
<tr><td><b>Lives in your chats</b></td><td>Telegram, Slack and Discord from one process, one conversation per chat or thread. Voice notes, photos, files and PDFs. A message sent mid-turn joins that turn. In team groups it answers only when addressed.</td></tr>
<tr><td><b>Asks before risky actions</b></td><td>Every shell command of the agent is judged before it runs. Ordinary work runs at once. A recursive delete, a <code>git push</code>, a deploy or another risky command shows you the exact command with <b>Run once</b> and <b>Deny</b> in Telegram or the web app. Wiping your home folder or a disk, <code>sudo</code> and force-pushes to <code>main</code> never run. Schedules, the API and <code>carl ask</code> refuse instead of asking.</td></tr>
<tr><td><b>Kernel sandbox on macOS</b></td><td>Commands you send with <code>/run</code> and command schedules run under a Seatbelt profile that cannot read Carl's secrets or your SSH, AWS, GPG and Keychain stores. The native binary does not sandbox the agent's own commands; those are held by the approval above.</td></tr>
<tr><td><b>Any model, your login</b></td><td>Claude through your Claude Code login, GPT through Codex, the Anthropic, OpenAI, OpenRouter and Gemini APIs, any compatible API you add in `models.json`, or a local model. Fallbacks take over only when the primary cannot answer, and nothing runs twice.</td></tr>
<tr><td><b>Schedules, webhooks, API</b></td><td>Cron jobs that start fresh each run, with a check that flags schedules spending tokens for nothing. GitHub, Stripe and form webhooks. An OpenAI-compatible <code>/v1/chat/completions</code>.</td></tr>
<tr><td><b>Learns from its mistakes</b></td><td>A psyche of plain files: its values, a persona, an open log of its own failures, and a daily pass that turns them into lessons you can approve or revert.</td></tr>
<tr><td><b>Native &amp; formally verified</b></td><td>Single <code>~1 MB</code> compiled binary built in <a href="https://github.com/michael-berardi/clack">Clack 0.5.3</a> with zero Node.js runtime (<code>372</code> proved contracts, <code>0</code> unproved, <code>0</code> unsafe blocks), powered by native <a href="https://github.com/michael-berardi/gauss">Gauss</a>. The embedded web app uses no framework.</td></tr>
</table>

## Install

macOS 14+ on Apple silicon:

```sh
curl -fsSL https://github.com/michael-berardi/carl/releases/latest/download/install.sh | sh
carl setup      # channel, credentials, model, health check
carl gateway    # chats, web app, API and schedules
```

The installer checks the release archive's SHA-256 against `SHA256SUMS`, installs the standalone native `carl` binary (zero Node.js runtime) into `~/.carl/app/current`, and links `~/.local/bin/carl` (add `~/.local/bin` to your PATH if needed). Setup stores secrets in a file only you can read. For Telegram it asks you to message your bot once, so it knows who you are; by default it answers nobody else.

The installer gives you the native binary. The [Node.js gateway](docs/updates.md#the-nodejs-gateway) is a second program in the same release. Only it has MCP servers, voice notes, feedback intake, several bots in one process, metered fallback models, schedule options such as `skipUnless`, SDK extensions and the UltraTerm integration.

<details>
<summary>From source (Clack 0.5.3)</summary>

```sh
git clone https://github.com/michael-berardi/carl && cd carl
clack verify --strict .
clack build --release -o carl .
./carl setup
./carl gateway
```

</details>

## Quick start

Message your bot, or open `http://127.0.0.1:8642/` with the API key setup created. `/status` shows what it is doing, `/stop` stops a turn, `/new` starts fresh. `carl update` installs a new release.

```
carl doctor          check config, model logins and channels
carl ask "..."       one turn from the terminal
carl prompt          the exact system prompt and tools, with token counts
carl update          install the latest release (--rollback to undo)
carl help            every command
```

## Runtime

Carl runs on [Gauss](https://github.com/michael-berardi/gauss), its only production dependency. It runs independent tool calls in parallel, spills large outputs to files and compacts context without a model call. Performance comparisons made with earlier engines do not describe this release.

If Carl makes supervising your agents easier from your phone, starring the repo helps others find it. Rough edges → [open an issue](https://github.com/michael-berardi/carl/issues).

## Principles

Carl is private, free and neutral.

- **Private.** Local state, no analytics. Configured providers and tools still receive requests; see Privacy below.
- **Free.** MIT-licensed, with no paid tier. Providers bill you directly.
- **Neutral.** No preferred model, harness or ideology. You give it its values.

## Privacy

No telemetry, analytics or install ID.
Messages go only to the model providers, chat platforms, tools and integrations you configure.
Carl asks GitHub for the latest release only when you run `carl update` or press **Check now**. The Node.js gateway also asks once a day; `CARL_NO_UPDATE_CHECK=1` turns that off.
Settings, secrets, transcripts, logs and schedules stay in `~/.carl` (`CARL_HOME`) by default, readable only by you.
Stop Carl and delete that folder to remove them; optional integrations, caches and every request: [PRIVACY.md](PRIVACY.md).

## Safety

Carl runs tools with your permissions, because it does real work. It judges every shell command of the agent first: ordinary commands run, risky ones wait for your **Run once**, and the worst never run. When Carl cannot ask you, a risky command does not run. A command that runs has your full permissions: the native binary does not put the agent in a sandbox, and the guard cannot see what a script does inside. Read [docs/SAFETY.md](docs/SAFETY.md) before giving an agent access to files or tools.

## Documentation

| Guide | What it covers |
|---|---|
| [Channels](docs/CHANNELS.md) | Telegram, Slack, Discord, team groups, files and voice, web app, webhooks, API |
| [Configuration](docs/CONFIGURATION.md) | `carl.json`, MCP servers, voice notes, every command |
| [Models and routing](docs/MODELS.md) | Fallbacks, plan-first chains, local models, the Claude Code route |
| [Schedules](docs/SCHEDULES.md) | Cron and interval jobs, command jobs, skip gates, the waste check |
| [Safety](docs/SAFETY.md) | What runs, what asks, what is refused, and what is not covered |
| [The psyche](docs/PSYCHE.md) | Self, persona, shadow, lessons, procedures and the mirror |
| [Modules](docs/MODULES.md) | Work queue, asks, feedback intake, UltraTerm, your own extensions |
| [Posting](docs/POSTING.md) | Social posts from draft files, only after your approval |
| [Updates](docs/updates.md) | `carl update`, rollback, and the daily check of the Node.js gateway |
| [Telegram delivery](docs/TELEGRAM-DELIVERY.md) | Retries, ambiguous sends and the message audit log |

## Development

```sh
npm ci
npm run verify          # typecheck + unit tests
npm run test:e2e        # optional: real model credentials, fake Telegram
```

`test/e2e.ts` drives the whole gateway against a fake Telegram Bot API and a temporary home, using your real Codex or Claude login; set `CARL_E2E_MODEL` to choose the model. See [CONTRIBUTING.md](CONTRIBUTING.md).


## Native Clack Architecture

Carl `1.0.16` is compiled directly to native machine code with [Clack 0.5.3](https://github.com/michael-berardi/clack) — no Node.js runtime, no `node_modules`, and zero runtime dependencies:

- **Contract-verified:** `clack verify --strict .` passes with **372 proved / 973 runtime-checked / 0 unproved** obligations and **0 unsafe blocks**.
- **Single binary with embedded Web App PWA:** ~1 MB executable (`40x` smaller than the Node runtime), `~4–8 ms` cold startup (`22x+` faster), `~6 MB` peak RSS (`10x` lower), serving the exact framework-free Web App PWA (`/`, `/carl/*`), OpenAI-compatible `/v1/*` API, Telegram Bot API, Slack/Discord delivery, Seatbelt sandbox, schedules, and psyche.
- **Full suite:**

```sh
clack verify --strict .
clack test .
bash clack/tests/test_carl_clack.sh
```

## License

MIT. Powered by [Gauss](https://github.com/michael-berardi/gauss) (MIT).

---

**Works well with** [Gauss](https://github.com/michael-berardi/gauss) (harness & SDK) · [UltraCompress](https://github.com/michael-berardi/ultracompress) (session compaction) · [USAP](https://github.com/michael-berardi/ultraterm-subagent-protocol) (subagent delegation) · [All projects →](https://github.com/michael-berardi)

Part of [Pareto Cybernetics](https://paretocybernetics.com/projects/carl/): free, private, open-source tools for working with AI agents.
