# The psyche

The psyche is a set of plain files in `~/.carl/psyche/`. You can read and edit them in the web app.

| Layer | File | What it does |
|---|---|---|
| Self | `self.md` | Values that hold in every situation. |
| Persona | `persona.md` | Tone and role: what the bot is for you. |
| Lessons | `integrated.md` | Lessons you approved. |
| Shadow | `shadow.jsonl` | A record of Carl's own failures. |
| Mirror | `decisions.jsonl` | Your decisions and their outcomes. |

`carl prompt --full` shows the prompt built from Self, Persona and Lessons. `carl reflect --pending` lists lessons waiting for you; `--approve`, `--decline` and `--revert` act on one by its id.
