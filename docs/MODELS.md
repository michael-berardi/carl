# Models and routing

Carl has no built-in model. You choose one in `carl.json` and sign in with `carl login <provider>`.

- A primary model, plus fallbacks used only when the primary provably cannot answer: out of quota or credits, a 5xx outage, or an OpenRouter route with no endpoints (see [Routing](#routing)).
- Switch the model per conversation or globally.

## Routing


`model` is the primary. `fallbackModels` are used, in order, only when the provider itself says the primary cannot answer:

- out of quota or credits: a plan, usage or session limit, an HTTP 402 or 429 (OpenRouter's "insufficient credits" included);
- a deprecated, unconfigured or plan-ineligible model (HTTP 410, "model is deprecated", "isn't included in your plan", or an unconfigured provider);
- a 5xx outage, or an OpenRouter route with no endpoints (404 "No endpoints available").
- a provider's content-filter refusal: an HTTP 400 whose error code names content inspection or moderation (`data_inspection_failed`, `content_policy_violation`). It judges the input, not the model, so the next model answers and the model is not benched.

The work moves before any output was written. A failure after output, or after a tool ran, finishes the turn on the model that started it, so the partial answer or the tool call is never duplicated. The warning in the log and the `fallback` event name the provider's own words. A failed model stays benched: until the reset time the provider gave, 2 minutes after a 5xx outage, 10 minutes for a route with no endpoints, or 30 minutes when a quota refusal gave no hint. A bad login or an unknown error fails with its own message instead of quietly moving your work to another model.

**Optional: plan first, pay-per-use last.** A subscription plan answers until its quota runs out and then refuses until it resets, so a chain made only of plans goes quiet once they are all used up. End the chain with a pay-per-use model, sign in to it with `carl login <provider> --api-key`, and mark it in `meteredFallbackModels`:

```json
{
  "model": "provider-a/plan-model",
  "fallbackModels": ["provider-b/metered-model"],
  "meteredFallbackModels": ["provider-b/metered-model"]
}
```

The metered model takes a turn only after the plans above it are refused. Carl logs that once per bench window and marks the `fallback` event `metered: true`, so paid use is visible. `carl doctor` warns, without failing, when no model in the chain is marked.

Carl uses exactly the `fallbackModels` you list, in order; without the key there are none. A fallback whose provider is unavailable (Claude Code when `claude.enabled` is false, a provider with no login) is skipped with a named warning rather than blocking startup. A model your provider's catalog does not list can be added in the agent folder's `models.json`.


## Local models


A model served by a local-model manager (Steak Pi's `steak-pi local`: a llama-server started on demand under a lease) works as `model` or as a fallback. Add it with `steak-pi local add` (a LoRA adapter added there works unchanged: Carl only sees the model id), then point Carl at the main Pi registry and load the manager's Pi extension, which takes a lease while a turn runs and lets go afterwards:

```json
{
  "model": "local/my-model",
  "fallbackModels": ["provider-a/plan-model"],
  "modelsPath": "~/.pi/agent/models.json",
  "extensions": ["<steak-pi package>/extensions/local/index.ts"]
}
```

The extension is TypeScript and imports modules from its own package; Carl loads it as is, and protects the whole package folder (the nearest one with a `package.json`) from the agent along with the file. Without the extension nothing leases the server, so a stopped server answers "connection refused".

When the local model cannot answer before any output, the turn moves to the next `fallbackModels` entry, the local model is benched for 2 minutes, and the log and `fallback` event name the cause. That covers a manager refusal (`steak-pi local: REFUSED (on-hold|quiet-day|insufficient-memory|other-server|...)`) and a refused connection to a loopback `baseUrl`. A refused connection to a remote host is not treated this way. `carl doctor` runs `steak-pi local check <id>` for each local model in the chain and prints whether it fits or is refused; a missing `steak-pi` (looked up on your PATH) is a warning, never a failure.


## The Claude route


Carl reaches Claude through the official, unmodified Claude Code CLI and the login you already have. It never reads, copies or refreshes Claude credentials. The design follows NousResearch's claude-subscription-directsdk Hermes plugin (MIT).

- **One process per call:** each model call starts `claude -p` with stream-json in and out. Claude Code's own tools, skills, settings, slash commands, auto-compaction and session files are all off. Carl runs the agent loop and executes every tool itself; Claude Code is only the model client. Starting the CLI costs about 0.8 s, so when a reply asks for a tool, Carl starts the next call's process while the tool runs; that call then reaches the API in about 50 ms. The spare is used once, only by a call with the same model, settings, prompt, tools and login, and is stopped after 2 minutes unused.
- **Content only through official inputs:** Carl supplies a system prompt file, history frames, an inventory of its tools (served by an inert MCP server that refuses to run anything), and generation settings.
- **One upstream request per call:** a single-use relay on loopback forwards exactly one request to `api.anthropic.com` and refuses the CLI's own retries.
- **Never billed to an API account by accident:** the relay refuses to forward when the CLI authenticates with an API key instead of the subscription login. `ANTHROPIC_API_KEY` and similar backend overrides are removed from the CLI's environment.
- **More than one login:** with several logins (`claude.configDirs`), Carl moves to the next one only when the first is refused before it has produced any output.

Carl is not affiliated with Anthropic. Use of Claude through your subscription is subject to Anthropic's terms for your plan.
