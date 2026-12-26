# Security

## Reporting

Report vulnerabilities privately through GitHub's security advisory form for this repository ("Report a vulnerability"). Please do not open a public issue for a security problem.

## What Carl protects

- **Who can talk to it:** in Telegram, only the chat ids in `CARL_ALLOWED_CHAT_IDS`.
- **The API:** every route except the health check and the static web app needs the bearer key when `CARL_API_TOKEN` is set, compared in constant time. The listener binds to loopback by default.
- **Risky actions:** every shell command of the agent is judged before it runs. Carl asks before risky ones and refuses the worst.

[docs/SAFETY.md](docs/SAFETY.md) says what this covers.

## What it does not protect

Carl acts with the authority you give it. It does not sandbox the agent, and the guard is a tripwire, not a proof.
