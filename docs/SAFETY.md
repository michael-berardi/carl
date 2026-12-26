# Safety

Carl runs tools with your own permissions, because it does real work. 

## What is judged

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

**What Carl does not do:**

- It does not sandbox the agent. The macOS sandbox covers only the commands you send with `/run`, commands approved through `/v1/approvals` and command schedules. A command that runs has your full permissions, and the guard does not look inside programs: `npm test` or `python3 build.py` runs without a question and can do anything you can.
- It does not ask before a command schedule runs. You wrote that command; only the "never runs" list stops it.

Carl's own tokens and its approval secret are removed from the environment of Gauss and of every command.

The check reads the text of a command. It is a tripwire for mistakes and prompt injection, not a proof: a program that is allowed to run, or any other program of yours, can still change Carl's files, including the ones that carry your answers.
