# Security

## Reporting

Report vulnerabilities privately through GitHub's security advisory form for this repository ("Report a vulnerability"). Please do not open a public issue for a security problem.

## What Carl protects

This list describes the TypeScript gateway in `src/`. The native `carl` binary judges every shell command of the agent, asks you before risky ones and refuses the worst, but it does not sandbox the agent: [docs/SAFETY.md](docs/SAFETY.md) says what it covers and what it does not.

- **Who can talk to it:** only the user ids in each channel's `allowFrom`. Messages and button presses from anyone else are ignored and logged.
- **The API:** every route except the static web-app shell needs the bearer key, compared in constant time. The listener binds to loopback unless you change `api.host`. Webhooks need the key or a valid HMAC signature.
- **Carl's own files, secrets and your disk:** on macOS shell commands, MCP servers (except those listed in `trustedMcp`), the file tools, speech-to-text and command schedules run in a Seatbelt sandbox. The agent may write only its working areas, temp folders and folders you list; it cannot read Carl's credential files or the usual credential stores of your other tools (SSH, AWS, GnuPG, npm, GitHub CLI, Docker, Claude Code, Codex, the Keychain), move Carl's, launch apps, reach tmux or Docker, signal other processes, or call Carl's API. Those programs get an allowlisted environment, so Carl's tokens and keys exported in your shell never reach them. [docs/SAFETY.md](docs/SAFETY.md) has the full list.
- **Read-only web fetching (`web_fetch`):** when enabled in `tools`, Carl fetches only public `http://` and `https://` URLs with no embedded credentials, resolves DNS up front, refuses loopback, private, link-local, CGNAT, ULA, metadata and non-public IPv4/IPv6 addresses (including across every redirect hop), pins the validated IP to prevent DNS rebinding, enforces wire/decompressed size and time limits, sends no cookies or credentials, and wraps page text in an untrusted-data boundary.
- **Risky actions:** the guard asks the operator before destructive, publishing, deploying or app-automating commands, and refuses outright where nobody can be asked.
- **Billing:** the Claude route only forwards requests that authenticate with the subscription login (an OAuth token). It refuses API-key authentication rather than bill an API account.

## What it does not protect

Carl acts with the authority you give it. The sandbox does not limit the network or reading non-credential files. Trusted MCP servers act with your full permissions; every tool of theirs that does more than read asks you first (a read-only allowlist, plus `guard.allowTools`, runs freely). The guard is a tripwire, not a proof. Credential files outside the stores Carl knows (a key kept somewhere unusual, browser profiles, desktop apps' logins) remain readable to the agent. On macOS any program can read the startup environment of the user's other programs, so keep keys in files rather than exported shell variables. On Linux and Windows there is no kernel sandbox yet; Carl logs that at startup.
