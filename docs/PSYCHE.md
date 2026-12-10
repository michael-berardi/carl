# The psyche


The psyche is a set of plain files in `~/.carl/psyche/`.

| Layer | File | What it does |
|---|---|---|
| Self | `self.md` | Values that hold in every situation. They come first in the prompt and outrank the persona. The starter values include neutrality: on contested questions Carl lays out the main views fairly and leaves the judgment to you. |
| Persona | `persona.md` | Tone and role: what the bot is for you. |
| Shadow | `shadow.jsonl` | An open record of Carl's own failures: tool errors, stopped runs, operator corrections, and mistakes it admits with `shadow_note`. Nothing is hidden. |
| Lessons | `integrated.md` | The shadow, integrated. Each day the individuation pass compares Self with what Carl actually did and rewrites at most 12 lessons. It reports contradictions and proposed fixes to you. |
| Procedures | `procedures.jsonl`, `proposals.jsonl` | What the pass does with its own proposals. One that only changes Carl's own reply phrasing or adds a check before a claim becomes a standing procedure in the prompt; the nightly report lists each one with its revert command (`/reflect revert <id>`, `carl reflect --revert <id>`), and a reverted one is never re-adopted automatically. Anything that genuinely needs the operator — permissions or approval authority, spending money or commercial terms, client data or commitments, outbound messaging to other channels, runtime/code/config changes, or an open policy question — is queued for you (`/reflect pending`, `/reflect approve <id>`, `/reflect decline <id>`). Declined and reverted items are not re-adopted or re-queued automatically. |
| Mirror | `decisions.jsonl` | Your decisions and their outcomes, recorded with `decision_log`. `/mirror <dilemma>` reflects a decision back honestly: contradictions with your record, no flattery and no verdict. It ends with the question you most need to answer. |

Only Self, Persona, Lessons and standing procedures enter the prompt. The pass reads only delivered replies written since its last run (paired with their triggering prompt, skipping intermediate tool narration, intercepted reply-check drafts and withheld replies) alongside Persona and pending proposals, so old incidents and unsent drafts are not reported. The ledgers stay on disk and are read only when needed. A run that fails because a provider refused access (login expired, quota used, model unavailable to the account) is kept in the ledger as `provider_failed`, not `run_failed`: doctor and your provider cards already report it, so individuation never proposes an operator question about infrastructure.

With the UltraTerm module on, Carl joins UltraTerm's own learning loop instead of running a second one. Dream and Nightmare read Carl's shadow and decision ledgers along with every other agent's work. Lessons the operator approves reach Carl through shared memory. Carl then runs no individuation pass and keeps no `integrated.md` in its prompt. Set `"learning": "carl"` to keep Carl's own pass, or `"ultraterm"` to use UltraTerm's loop without the rest of the module.
