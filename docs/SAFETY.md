# Safety


Carl runs tools with your own permissions, because it does real work. Two layers keep that safe.

**A kernel sandbox for everything the agent can influence (macOS).** Shell commands, MCP servers (except the ones you name in `trustedMcp`), the read, edit and write tools, speech-to-text and command schedules all run under one Seatbelt profile that:

- lets the agent write only its working areas (`workspace`, `memory`, `media`, `spill` — including its own temp and cache folders under `spill/`) and any folders you list in `agentWritable`. Everything else, including Carl's own files, programs on `PATH`, shell startup files, skills and your other projects, is read-only to it;
- keeps Carl's own code, extensions and any `.pi` extension folder unwritable even inside those areas, and keeps the working areas themselves from being moved or swapped for a link;
- closes UltraTerm's bot folder (`~/.hermes`: the old gateway's config, secrets and backups) except its `scripts`;
- denies reads of credential files: Carl's (`.env`, configured env files, the model logins in `auth.json`, plus any files you list in `ultraterm.secretFiles`, such as a control server's local token) and the usual stores of your other tools (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.npmrc`, `~/.kube`, the GitHub CLI's and gcloud's config, Docker's config, Codex's and Claude Code's credential files, the Keychain files), and moving, renaming or hardlinking Carl's;
- blocks the routes that run work outside the sandbox or reach your credentials: `osascript`, `open`, `launchctl`, `crontab`, `at`, `shortcuts` and `sudo`, Apple Events, LaunchServices, tmux and Docker sockets, signals to other processes, the Keychain, your SSH agent, and Carl's own API port;
- passes only an allowlist of environment variables (`PATH`, `HOME`, locale, terminal, proxy and similar). Carl's secrets and keys exported in your shell are dropped; list names the agent should get in `shellEnv` (their values may live in the env files).

Programs Carl itself starts outside the sandbox (Claude Code, UltraTerm's helpers, UltraCompress, trusted MCP servers) are resolved once at startup and run from a Carl-only folder with a `PATH` of folders the agent cannot write. Context files are read inside the sandbox, so a link cannot pull a secret into the prompt. Trusted MCP servers act with your permissions, so every tool of theirs that does more than read (opening workers, typing into terminals, queueing or approving jobs, writing notes) asks you first, also from codemode scripts; their read-only tools run freely. Reading a trusted server's MCP resources asks too. Add read-only tools of your own servers under `guard.allowTools` as `["server/tool regex", "reason"]`. Tools that should act only on your own request go under `guard.operatorTools`: they run without a card only in your own chat (Telegram or the CLI, never a schedule, webhook or the API) and only when the call's `evidence` quotes words from your latest message; otherwise they ask as usual.

The sandbox is a boundary for Carl's own files and secrets and for the rest of your disk, not for the network: the agent can still read your other files (the credential stores above excepted; a key kept somewhere unusual is readable), make network requests and use the authority of the tools you give it. On macOS any program you run can read the startup environment of your other programs, so keep keys in files rather than exported shell variables; Carl lists any credential-like names in its own environment at startup. On Linux and Windows the environment allowlist still applies, and the missing kernel boundary is logged at startup.

**A guard that asks before risky actions.** Commands are parsed into simple commands, respecting quotes and heredocs, and judged by what actually runs:

- **Never runs:** `sudo`, recursive deletes of root, home or system directories, disk formatting, raw device writes, force-pushes to `main` or `master`, and file-tool writes into Carl's control plane.
- **Asks first:** recursive deletes, `git push`, destructive git, killing processes, services, deploys, publishing, production data and billing changes. Also anything that hides the real command: `eval`, `sh -c`, interpreters with inline code, a variable used as the command, and base64-decoded content. File writes to `.ssh`, `.aws`, shell startup files, LaunchAgents and git hooks ask too.
  - In Telegram, Slack or Discord, Carl shows you the exact command (or file content) with **Run once** and **Deny** buttons. No answer within 5 minutes means no.
  - Runs with nobody to ask (schedules, the API) refuse instead.

The guard is a tripwire for mistakes and prompt injection, not a proof. The sandbox is the boundary for Carl's own files and secrets. Carl also holds whatever authority you give it through tools: if it can start workers or drive other apps, it can ask them to act. Programs the sandbox blocks are refused up front with that reason.

Add your own rules under `guard.hardline` and `guard.dangerous` in `carl.json`.
