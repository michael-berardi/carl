<p align="center">
  <a href="https://paretocybernetics.com/projects/carl/"><img src="docs/assets/banner.png" alt="Carl: message your AI agents, approve the risky part with a tap" width="100%"></a>
</p>

<h1 align="center">Carl</h1>

<p align="center"><b>Message your AI agents. Approve the risky part with a tap.</b></p>

<p align="center">
  <a href="https://github.com/michael-berardi/carl/releases/latest"><img src="https://img.shields.io/github/v/release/michael-berardi/carl?style=flat-square&label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-22.19%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node 22.19+">
  <img src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20WSL-555?style=flat-square" alt="macOS, Linux, WSL">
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

It is small on purpose. Powered by Gauss, a cold `carl` prompt takes **211 ms** (5,857 ms on the Pi SDK it replaced), with 1 production package instead of 117 and 40% less idle RAM, same model and same 6/6 pass rate (measured 2026-12-11, table below).

<table>
<tr><td><b>Lives in your chats</b></td><td>Telegram, Slack and Discord from one process, one conversation per chat or thread. Voice notes, photos, files and PDFs. A message sent mid-turn joins that turn. In team groups it answers only when addressed.</td></tr>
<tr><td><b>Asks before risky actions</b></td><td>Deletes, <code>git push</code>, deploys and billing changes show you the exact command with <b>Run once</b> and <b>Deny</b>. <code>sudo</code> and force-pushes to <code>main</code> never run. Unattended runs refuse instead of asking.</td></tr>
<tr><td><b>Kernel sandbox on macOS</b></td><td>Shell, MCP servers and file tools run under one Seatbelt profile. The agent can write only its own folders and cannot read Carl's secrets or your SSH, AWS, GPG and Keychain stores.</td></tr>
<tr><td><b>Any model, your login</b></td><td>Claude through your Claude Code login, GPT through Codex, the Anthropic, OpenAI, OpenRouter and Gemini APIs, any compatible API you add in `models.json`, or a local model. Fallbacks take over only when the primary cannot answer, and nothing runs twice.</td></tr>
<tr><td><b>Schedules, webhooks, API</b></td><td>Cron jobs that start fresh each run, with a check that flags schedules spending tokens for nothing. GitHub, Stripe and form webhooks. An OpenAI-compatible <code>/v1/chat/completions</code>.</td></tr>
<tr><td><b>Learns from its mistakes</b></td><td>A psyche of plain files: its values, a persona, an open log of its own failures, and a daily pass that turns them into lessons you can approve or revert.</td></tr>
<tr><td><b>Small and readable</b></td><td>TypeScript on Node 22.19+, no build step, powered by <a href="https://github.com/michael-berardi/gauss">Gauss</a> (one zero-dependency engine — 0.62 MB installed, down from 118 MB and 117 packages). The web app uses no framework.</td></tr>
</table>

## Install

macOS or Linux:

```sh
curl -fsSL https://github.com/michael-berardi/carl/releases/latest/download/install.sh | sh
carl setup      # channel, credentials, model, health check
carl gateway    # chats, web app, API and schedules
```

Windows (PowerShell, runs Carl in WSL):

```powershell
irm https://github.com/michael-berardi/carl/releases/latest/download/install.ps1 | iex
```

The installer checks the bundle's SHA-256, uses your Node 22.19+ or fetches its own, and puts `carl` in `~/.local/bin` (add it to your PATH if needed). Setup stores secrets in a file only you can read. For Telegram it asks you to message your bot once, so it knows who you are; by default it answers nobody else.

<details>
<summary>From source</summary>

```sh
git clone https://github.com/michael-berardi/carl && cd carl
npm ci --omit=dev
./bin/carl setup
./bin/carl gateway
```

</details>

## Quick start

Message your bot, or open `http://127.0.0.1:8642/` with the API key setup created. `/status` shows what it is doing, `/stop` stops a turn, `/new` starts fresh and `/update` installs a new release.

```
carl doctor          check config, model logins and channels
carl ask "..."       one turn from the terminal
carl prompt          the exact system prompt and tools, with token counts
carl update          install the latest release (--rollback to undo)
carl help            every command
```

## Why it is small

Most bot frameworks send tens of thousands of tokens of instructions and tool schemas with every message. Carl runs on [Gauss](https://github.com/michael-berardi/gauss) with zero third-party runtime dependencies: its fixed prompt stays small and cache-stable, large MCP toolsets defer behind `tool_search` and `mcp_call` (or `codemode`), multiple tool calls in one turn run in parallel, large tool output spills to a file with head and tail kept, and context compaction is deterministic (<5 ms, zero LLM calls).

Measured 2026-12-11 on the same 6-task gateway suite (paired and interleaved, same model, Claude Sonnet 5.5, and workspace), replacing the Pi SDK with Gauss delivered wins across footprint, startup, memory, tokens and speed, with the same 6/6 pass rate:

| Metric | Carl 0.27.4 (Pi SDK) | Carl 0.29.0 (Gauss 0.4.2) | Delta |
|---|---:|---:|---:|
| Installed dependencies (production) | 117 packages · 118.1 MB | **1 package · 0.62 MB** | **−99.5%** |
| Cold `carl prompt` | 5,857 ms | **211 ms** | **28× faster** |
| Gateway boot | 642 ms | **310 ms** | **2.1× faster** |
| Idle / active gateway RAM | 161.5 / 132.6 MB | **97.3 / 92.0 MB** | **−40% / −31%** |
| Total wall time (6 tasks) | 35.3 s | **26.1 s** | **−26.1%** |
| Total prompt tokens | 70,622 | **57,767** | **−18.2%** |
| Uncached input tokens | 11,506 | **1,740** | **−84.9%** |
| Prompt cache hit rate | 83.7% | **97.0%** | **+13.3 pp** |
| Long-context + compaction | 15.2 s · 26.3k tok | **8.7 s · 21.4k tok** | **−42.7% time** |
| Accuracy / safety pass rate | 6/6 | **6/6** | **100%** |

Wall times and cache rates depend on the provider's load that hour. Two earlier runs of the same suite the same day and the day before (Carl 0.28.5 and 0.28.0) pointed the same way: 21% to 27% less wall time, 36% to 42% less idle RAM, and a 31× to 32× faster cold prompt.

### Against the Hermes gateway Carl replaced

Hermes Agent 0.21.5 (the UltraBot configuration, same Claude Sonnet 5.5 on the same login, medium reasoning, its API server) against Carl 0.29.0, through each gateway's OpenAI-compatible API on the same fixture workspace, paired and interleaved, measured 2026-12-11. Both passed 6/6 checks:

| Metric | Hermes 0.21.5 | Carl 0.29.0 | Delta |
|---|---:|---:|---:|
| Python / Node dependencies installed | 87 packages · 169 MB | **1 package · 0.62 MB** | **−99.6%** |
| Gateway boot | 2,274 ms | **206 ms** | **11× faster** |
| Idle / active gateway RAM | 307.1 / 254.1 MB | **96.3 / 61.1 MB** | **−69% / −76%** |
| Total wall time (6 tasks) | 62.1 s | **31.1 s** | **−49.9%** |
| Total prompt tokens | 512,908 | **62,697** | **−87.8%** |
| Prompt tokens, "17 × 23" | 31,791 | **3,270** | **9.7× fewer** |
| Long-context + compaction | 18.8 s · 191.9k tok | **8.9 s · 21.5k tok** | **−52.6% time** |

One run each; Hermes reports no cached-token counts, so cache rates are not compared. This replaces an earlier 2026-10-15 comparison against an older Carl.

## Principles

Carl is private, free and neutral.

- **Private.** Local state, no analytics. Configured providers and tools still receive requests; see Privacy below.
- **Free.** MIT-licensed, with no paid tier. Providers bill you directly.
- **Neutral.** No preferred model, harness or ideology. You give it its values.

## Privacy

No telemetry, analytics or install ID.
Messages go only to the model providers, chat platforms, tools and integrations you configure.
Once a day Carl asks GitHub anonymously for the latest release; `CARL_NO_UPDATE_CHECK=1` turns that off.
Settings, secrets, transcripts, logs and schedules stay in `~/.carl` (`CARL_HOME`) by default, readable only by you.
Stop Carl and delete that folder to remove them; optional integrations, caches and every request: [PRIVACY.md](PRIVACY.md).

## Safety

Carl runs tools with your permissions, because it does real work. On macOS a kernel sandbox keeps the agent away from Carl's own files, its secrets and your credential stores. A guard asks before risky commands. Linux and Windows have the guard but no kernel boundary, and on every platform the agent can still use the network and the tools you give it. Read [docs/SAFETY.md](docs/SAFETY.md) before giving an agent access to files or tools.

## Documentation

| Guide | What it covers |
|---|---|
| [Channels](docs/CHANNELS.md) | Telegram, Slack, Discord, team groups, files and voice, web app, webhooks, API |
| [Configuration](docs/CONFIGURATION.md) | `carl.json`, MCP servers, voice notes, every command |
| [Models and routing](docs/MODELS.md) | Fallbacks, plan-first chains, local models, the Claude Code route |
| [Schedules](docs/SCHEDULES.md) | Cron and interval jobs, command jobs, skip gates, the waste check |
| [Safety](docs/SAFETY.md) | The macOS sandbox, the approval guard and what neither covers |
| [The psyche](docs/PSYCHE.md) | Self, persona, shadow, lessons, procedures and the mirror |
| [Modules](docs/MODULES.md) | Work queue, asks, feedback intake, UltraTerm, your own extensions |
| [Posting](docs/POSTING.md) | Social posts from draft files, only after your approval |
| [Updates](docs/updates.md) | The daily check, `/update`, automatic installs and rollback |
| [Telegram delivery](docs/TELEGRAM-DELIVERY.md) | Retries, ambiguous sends and the message audit log |

## Development

```sh
npm ci
npm run verify          # typecheck + unit tests
npm run test:e2e        # optional: real model credentials, fake Telegram
```

`test/e2e.ts` drives the whole gateway against a fake Telegram Bot API and a temporary home, using your real Codex or Claude login; set `CARL_E2E_MODEL` to choose the model. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. Powered by [Gauss](https://github.com/michael-berardi/gauss) (MIT).

---

Part of [Pareto Cybernetics](https://paretocybernetics.com/projects/carl/): free, private, open-source tools for working with AI agents.
