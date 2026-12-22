# Configuration


`~/.carl/carl.json` (set `CARL_HOME` to move it). `model` is required; every other key is optional. `carl init` writes the file with an empty `model` for you to fill in.

```json
{
  "name": "Carl",
  "model": "provider-a/model-name",
  "fallbackModels": ["provider-b/other-model"],
  "thinking": "medium",
  "contextBudget": 100000,
  "tools": ["read", "bash", "web_fetch"],
  "contextFiles": ["~/team/AGENTS.md"],
  "skills": ["~/.agents/skills"],
  "skillAllow": ["deploy", "triage"],
  "telegram": { "allowFrom": [123456789], "homeChat": 123456789, "tokenEnv": "TELEGRAM_BOT_TOKEN",
                "groups": [{ "chat": -1001234567890, "members": { "987654321": "Alex" } }] },
  "api": { "port": 8642, "keyEnv": "CARL_API_KEY" },
  "stt": ["/path/to/transcribe", "{file}", "{output}"],
  "claude": { "configDirs": ["~/.claude", "~/.claude-work"] },
  "guard": { "hardline": [["\\bterraform\\s+destroy\\b", "terraform destroy"]] },
  "envFiles": ["~/.config/bot/.env"],
  "shellEnv": ["GITHUB_TOKEN"],
  "agentWritable": ["~/projects/scratch"],
  "trustedMcp": ["my-control-server"],
  "modelGuidance": [{ "match": "^provider-b/", "text": "Return the JSON shape the task names." }]
}
```

`modelGuidance` adds a line to the system prompt only when the model a turn starts on (the primary, or the fallback the router is using while the primary is benched) matches `match`, a case-insensitive regular expression over `provider/id`. Use it for a sentence a before/after run showed one model needs; Carl ships none.

**Voice notes with UltraVox (optional).** `"ultravox": {"enabled": true}` transcribes Telegram voice notes and audio files, and Slack and Discord audio attachments (`audio/*`, ogg, m4a, mp3, wav), locally with the UltraVox app (0.13 or newer); the agent sees `[voice note] <text>`. It is off unless you enable it. Options: `app` (the UltraVox.app folder, default `/Applications` then `~/Applications`), `model` (`"v2"` English or `"v3"` multilingual; default is UltraVox's own setting) and `dictionary` (a file of extra `Word = heard one, heard two` lines, applied after UltraVox's own custom dictionary). The control program runs inside the shell sandbox, one file at a time, with a 120 s limit. A failure is logged and the note says why (not installed, too old, no speech, timeout). `carl doctor` shows the program, its version and the model, and `carl setup` asks (default No) only when UltraVox is installed. `ultravox` and `stt` cannot both be set: Carl refuses that config and names both.

**More than one agent, one gateway.** `"agents": ["~/.carl-team"]` makes this gateway also run the agent in each listed home, as well as its own. Each home keeps its own `carl.json`, `.env`, persona, schedules, sessions, bot token and API port (set a different `api.port`), so each is a separate bot with its own rules. They share one process, one release and one update: the first agent (the home Carl starts in) installs updates, the restart waits until every agent is idle, and `carl update`, `carl status` and `carl send` work from any agent's home (`CARL_HOME=~/.carl-team carl status`). An extra agent that fails to load or start is logged and skipped; it never stops the first agent. Do not also run a separate `carl gateway` on a listed home.

MCP servers go in `~/.carl/mcp.json` (the same format as Claude Desktop). Give them `"exposure": "codemode"` so they stay behind the codemode tool. Carl runs servers started by a `command`; an entry with only a `url` (a remote server) is skipped and logged.

## Guard rules

`guard` adds to the built-in rules that [Safety](SAFETY.md) describes. It cannot loosen them.

| Key | What it does |
|---|---|
| `hardline` | List of `[pattern, reason]`. A command that matches never runs. |
| `dangerous` | List of `[pattern, reason]`. A command that matches asks first. |
| `mode` | `"risky"` (default) asks before risky commands. `"strict"` lets only a fixed list of read-only commands run and asks before everything else. Native binary only. |

Patterns are regular expressions; upper and lower case are the same. They are matched against the command without its quotes and backslashes. The native binary also matches them against each command in it as the shell would run it. The native binary has no lookbehind, backreferences or named groups, and `carl doctor` names a pattern it cannot use. Try a rule with `carl policy check <command>`.

## Commands


`carl --help` or `carl help` lists commands. Use `carl <command> --help` (or `-h`), including after a nested verb, to see usage without running it.

```
carl gateway            run Telegram, Slack, Discord, the API, the web app and schedules
carl setup              guided first run: channel, secrets, model, check
carl update             install the latest release (--check, --skip, --auto on|off|status, --rollback)
carl init               create ~/.carl with a starter carl.json
carl login [provider]   list model providers, or sign in to one
carl logout <provider>  remove a provider's stored credentials
carl doctor             check config, model logins, channels and files
carl status [--json]    the running gateway's status
carl ask [-c key] text  one turn from the terminal
carl prompt [--full]    the exact system prompt and tools, with token counts
carl send -t telegram:<chat> [--json] text
carl ask-post <id>      post an ask's questions (asks module)
carl reflect                  run the individuation pass now
carl reflect --pending        list adopted procedures and proposals waiting for you
carl reflect --approve <id>   approve a queued proposal into a standing procedure
carl reflect --decline <id> [reason]  decline a queued proposal so it is not asked again
carl reflect --revert <id>    undo a procedure the pass adopted
carl schedules          list schedules; `carl schedules audit [--days N] [--json]` flags the wasteful ones
carl post <command>     draft posts: dry-run, approve, now, schedule, status
carl app [--install]    open the web app in its own window; --install adds Carl.app (macOS)
carl version            show the version
```

When `model` is unset, `carl doctor` skips its primary login check and asks you to set a model before signing in. Configured fallback logins are still checked separately.
