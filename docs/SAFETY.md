# Safety

Carl runs tools with your own permissions, because it does real work. This page covers two programs: the native `carl` binary, which the installer gives you, and the TypeScript gateway in `src/`, which protects more.

## The native binary

**Every shell command of the agent is judged before it runs.** That covers all commands the agent gives to Gauss, with any model provider, including those of workers it starts. Gauss has no separate file tools, so editing a file is a shell command too.

| Verdict | What it covers | What happens |
|---|---|---|
| Runs | Ordinary work: reading and searching, `cd x && ls`, builds and tests, scripts in a file, writing files, deleting a single file, `git commit`, downloads with `curl`, looking at cloud and cluster state | It runs at once |
| Asks | Recursive or forced deletes, `git push`, `git reset --hard` and other git commands that lose work, killing processes, background services, deploys, publishing, production data and billing changes, reading credential files, and writing to `.ssh`, shell startup files or git hooks. Also anything that hides the real command: `eval`, `sh -c`, `python3 -c`, a variable used as the command, decoded content, and text Carl cannot read as a shell command or finds too tangled to judge. A web request for approvals to an address that may or may not be Carl's own. And any command that names Carl's own files, a raw disk or a credential file, unless Carl knows that it only looks (`ls`, `cat`, `grep`, `git status` and the like), and `curl -K` with options Carl cannot read | You see the exact command with **Run once** and **Deny**, and it does not run until you answer |
| Never runs | `sudo`, recursive deletes or permission changes of root, home or system folders (also with `find … -delete`, unless it looks for files with a certain name), formatting or overwriting a disk, shutting down the machine, force-pushes to `main` or `master`, reading keychain passwords, sending credentials to the network (an upload, or a web server in a credential folder), running a download without a look at it (`curl … \| sh`), changing Carl's own settings, state or approvals, and any command longer than 65,536 bytes | It is refused, and nobody can approve it |

A command that starts another one (`env`, `xargs`, `find -exec`, `ssh`) is judged by what it starts. Naming a dangerous command is not running it: `grep "rm -rf /" README.md` runs. `carl policy check <command>` shows the verdict for a command.

Shells do not all read a text the same way. Where bash 3.2, which macOS has as `/bin/bash`, newer shells and zsh could disagree about where a quote, comment or here document ends, Carl judges every reading it knows, and every piece of the text that could be a command, and the strictest verdict counts. So a line in such a text can be refused although your shell would only print it.

The work for one command has a limit, so the answer never takes long. A command that reaches the limit asks.

**Your own rules.** `guard.hardline` (never runs) and `guard.dangerous` (asks) in `carl.json` add patterns, and `"mode": "strict"` turns the question around: only a fixed list of read-only commands runs, and everything else asks. See [Configuration](CONFIGURATION.md#guard-rules). While `guard` has a mistake in it, every command that would run asks instead, and `carl doctor` names the mistake.

**Where you are asked.** In Telegram and in the web app, in the conversation the turn belongs to. Only that conversation can answer (in an allowed Telegram group, any member can), and one answer is good for one command. If you do not answer within 5 minutes (`CARL_APPROVAL_TTL_SECS`, 10 to 3600), the command is refused, and further commands of that turn that need approval are refused without asking. `/stop` ends the turn and the commands it started.

**Where nobody can be asked.** Prompt schedules, `/v1/chat/completions` and `carl ask` refuse everything that would ask; ordinary commands run. The model is told why.

**When something fails.** If Carl stops, the question cannot be delivered or the answer cannot be read, the command does not run. After a crash, the next start ends what is left of the turn and withdraws its question. Carl does not start a Gauss that has no `--tool-gate` option, and `carl doctor` reports it.

**What the native binary does not do:**

- It does not sandbox the agent. The macOS sandbox covers only the commands you send with `/run`, commands approved through `/v1/approvals` and command schedules. A command that runs has your full permissions, and the guard does not look inside programs: `npm test` or `python3 build.py` runs without a question and can do anything you can.
- It does not ask before a command schedule runs. You wrote that command; only the "never runs" list stops it.
- It does not use `guard.allowTools`, `guard.operatorTools` and `guard.readOnlyTools`. They are about MCP tools and belong to the TypeScript gateway.

Carl's own tokens and its approval secret are removed from the environment of Gauss and of every command.

The check reads the text of a command. It is a tripwire for mistakes and prompt injection, not a proof: a program that is allowed to run, or any other program of yours, can still change Carl's files, including the ones that carry your answers.

## The TypeScript gateway

Two layers keep it safe.

**A kernel sandbox for everything the agent can influence (macOS).** Shell commands, MCP servers (except the ones you name in `trustedMcp`), the read, edit and write tools, speech-to-text and command schedules all run under one Seatbelt profile that:

- lets the agent write only its working areas (`workspace`, `memory`, `media`, `spill` — including its own temp and cache folders under `spill/`) and any folders you list in `agentWritable`. Everything else, including Carl's own files, programs on `PATH`, shell startup files, skills and your other projects, is read-only to it;
- keeps Carl's own code, extensions and any `.pi` extension folder unwritable even inside those areas, and keeps the working areas themselves from being moved or swapped for a link;
- closes UltraTerm's bot folder (`~/.hermes`: the old gateway's config, secrets and backups) except its `scripts`;
- denies reads of credential files: Carl's (`.env`, configured env files, the model logins in `auth.json`, plus any files you list in `ultraterm.secretFiles`, such as a control server's local token) and the usual stores of your other tools (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.npmrc`, `~/.kube`, the GitHub CLI's and gcloud's config, Docker's config, Codex's and Claude Code's credential files, the Keychain files), and moving, renaming or hardlinking Carl's;
- blocks the routes that run work outside the sandbox or reach your credentials: `osascript`, `open`, `launchctl`, `crontab`, `at`, `shortcuts` and `sudo`, Apple Events, LaunchServices, tmux and Docker sockets, signals to other processes, the Keychain, your SSH agent, and Carl's own API port;
- passes only an allowlist of environment variables (`PATH`, `HOME`, locale, terminal, proxy and similar). Carl's secrets and keys exported in your shell are dropped; list names the agent should get in `shellEnv` (their values may live in the env files).

Programs Carl itself starts outside the sandbox (Claude Code, UltraTerm's helpers, trusted MCP servers) are resolved once at startup and run from a Carl-only folder with a `PATH` of folders the agent cannot write. Context files are read inside the sandbox, so a link cannot pull a secret into the prompt. Trusted MCP servers act with your permissions, so every tool of theirs that does more than read (opening workers, typing into terminals, queueing or approving jobs, writing notes) asks you first, also from codemode scripts; their read-only tools run freely. Reading a trusted server's MCP resources asks too. Add read-only tools of your own servers under `guard.allowTools` as `["server/tool regex", "reason"]`. Tools that should act only on your own request go under `guard.operatorTools`: they run without a card only in your own chat (Telegram or the CLI, never a schedule, webhook or the API) and only when the call's `evidence` quotes words from your latest message; otherwise they ask as usual.

The sandbox is a boundary for Carl's own files and secrets and for the rest of your disk, not for the network: the agent can still read your other files (the credential stores above excepted; a key kept somewhere unusual is readable), make network requests and use the authority of the tools you give it. On macOS any program you run can read the startup environment of your other programs, so keep keys in files rather than exported shell variables; Carl lists any credential-like names in its own environment at startup. On Linux and Windows the environment allowlist still applies, and the missing kernel boundary is logged at startup.

**A guard that asks before risky actions.** Commands are parsed into simple commands, respecting quotes and heredocs, and judged by what actually runs:

- **Never runs:** `sudo`, recursive deletes of root, home or system directories, disk formatting, raw device writes, force-pushes to `main` or `master`, and file-tool writes into Carl's control plane.
- **Asks first:** recursive deletes, `git push`, destructive git, killing processes, services, deploys, publishing, production data and billing changes. Also anything that hides the real command: `eval`, `sh -c`, interpreters with inline code, a variable used as the command, and base64-decoded content. File writes to `.ssh`, `.aws`, shell startup files, LaunchAgents and git hooks ask too.
  - In Telegram, Slack or Discord, Carl shows you the exact command (or file content) with **Run once** and **Deny** buttons. No answer within 5 minutes means no.
  - Runs with nobody to ask (schedules, the API) refuse instead.

The guard is a tripwire for mistakes and prompt injection, not a proof. The sandbox is the boundary for Carl's own files and secrets. Carl also holds whatever authority you give it through tools: if it can start workers or drive other apps, it can ask them to act. Programs the sandbox blocks are refused up front with that reason.

Add your own rules under `guard.hardline` and `guard.dangerous` in `carl.json`.
