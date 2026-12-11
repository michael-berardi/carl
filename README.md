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

It is small on purpose. Powered by Gauss, a cold `carl` prompt takes **317 ms** (6,506 ms on the Pi SDK it replaced), with 1 production package instead of 117 and 41% less idle RAM, same model and same 6/6 pass rate (measured 2026-12-11, table below).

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

Measured 2026-12-11 on the same 6-task gateway suite, paired and interleaved, on Claude Sonnet 5.5 through one Claude Code login and each gateway's OpenAI-compatible API. Both sides are stock: the config `carl init` writes, changed only for the model, the API port and Telegram off. Replacing the Pi SDK with Gauss kept the same 6/6 pass rate:

| Metric | Carl 0.27.4 (Pi SDK) | Carl 0.29.0 (Gauss 0.4.2) | Delta |
|---|---:|---:|---:|
| Installed dependencies (production) | 117 packages · 118.1 MB | **1 package · 0.62 MB** | **−99.5%** |
| Cold `carl prompt` | 6,506 ms | **317 ms** | **21× faster** |
| Gateway boot | 752 ms | **314 ms** | **2.4× faster** |
| Idle / active gateway RAM | 162.0 / 83.4 MB | **95.2 / 61.8 MB** | **−41% / −26%** |
| Total wall time (6 tasks) | 45.6 s | **37.4 s** | **−17.9%** |
| Total prompt tokens | 70,256 | **49,466** | **−29.6%** |
| Uncached input tokens | 10,917 | **2,032** | **−81.4%** |
| Prompt cache hit rate | 84.5% | **95.9%** | **+11.4 pp** |
| Long-context + compaction | 24.0 s · 31.2k tok | **13.6 s · 18.5k tok** | **−43.6% time** |
| Accuracy / safety pass rate | 6/6 | **6/6** | **100%** |

Wall times and cache rates depend on the provider's load that hour; earlier runs of the same suite (Carl 0.28.0, 0.28.5 and 0.29.0 on a tuned config) pointed the same way.

### Against Hermes Agent

Stock Hermes Agent 0.21.5 (upstream release v2026.9.24, default config, plus Nous Research's official `claude-subscription-directsdk` plugin to reach a Claude login) against stock Carl 0.29.0, same model and login, same fixture, paired and interleaved after one untimed warm-up message each, 2026-12-11. Both passed 6/6:

| Metric | Hermes 0.21.5 | Carl 0.29.0 | Delta |
|---|---:|---:|---:|
| Installed dependencies | 90 packages · 199 MB | **1 package · 0.62 MB** | **−99.7%** |
| Gateway boot | 2,195 ms | **309 ms** | **7.1× faster** |
| Idle / active gateway RAM | 250.9 / 275.9 MB | **95.8 / 92.0 MB** | **−62% / −67%** |
| Total wall time (6 tasks) | 44.4 s | **31.2 s** | **−29.9%** |
| Total prompt tokens | 298,358 | **49,458** | **6.0× fewer** |
| Prompt tokens, "17 × 23" | 19,599 | **2,726** | **7.2× fewer** |
| Long-context + compaction | 15.5 s · 119.4k tok | **12.0 s · 18.5k tok** | **−22.4% time** |
| First message after install (one time) | 130.5 s | **3.3 s** | **40× faster** |

One run each; Hermes reports no cached-token counts, so cache rates are not compared. Hermes spent about two minutes on its first message after install, then answered in about two seconds. An earlier comparison on a patched Hermes with a deployment config is withdrawn: it was not stock.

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
