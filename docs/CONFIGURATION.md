# Configuration

Carl keeps everything in `~/.carl` (set `CARL_HOME` to move it). `carl init` creates it; `carl setup --provider P --model M` writes `carl.json` and an API key.

```json
{
  "provider": "provider-a",
  "model": "model-name",
  "host": "127.0.0.1",
  "port": 8642,
  "guard": { "hardline": [["\\bterraform\\s+destroy\\b", "terraform destroy"]] }
}
```

Secrets go in `~/.carl/.env`, one `NAME=value` per line. Variables already set in the environment win.

| Variable | What it does |
|---|---|
| `CARL_API_TOKEN` | Key required on the API and web app |
| `CARL_PROVIDER`, `CARL_MODEL` | Override `provider` and `model` |
| `CARL_GAUSS_BIN`, `CARL_GAUSS_ARGS` | Which Gauss to run, and extra options for it |
| `CARL_WORKDIR` | Folder the agent works in |
| `CARL_HOST`, `CARL_PORT` | Where the gateway listens |
| `CARL_TELEGRAM_BOT_TOKEN`, `CARL_ALLOWED_CHAT_IDS` | Telegram bot and the chats it answers |
| `CARL_APPROVAL_TTL_SECS` | How long a question waits, 10 to 3600 |

## Guard rules

`guard` adds to the built-in rules that [Safety](SAFETY.md) describes. It cannot loosen them.

| Key | What it does |
|---|---|
| `hardline` | List of `[pattern, reason]`. A command that matches never runs. |
| `dangerous` | List of `[pattern, reason]`. A command that matches asks first. |
| `mode` | `"risky"` (default) asks before risky commands. `"strict"` lets only a fixed list of read-only commands run and asks before everything else. |

Patterns are regular expressions; upper and lower case are the same. There is no lookbehind, backreference or named group, and `carl doctor` names a pattern it cannot use. Try a rule with `carl policy check <command>`.

## Commands

`carl --help` lists them. `carl post status|dry-run|approve [draft]` handles text drafts in `~/.carl/drafts`; Carl does not publish them anywhere.
