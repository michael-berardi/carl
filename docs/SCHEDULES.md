# Schedules

Manage them in the web app or with:

```sh
carl schedules list
carl schedules add <name> <when> <prompt>
carl schedules remove <id>
carl schedules audit
```

`<when>` is an interval such as `every 30m`, `2h` or `1d`, from 10 seconds to 30 days. Cron expressions are not supported and are read as one hour. A schedule runs a prompt, or a command you wrote with `--command`.

Schedules run while the gateway runs. Carl records whether each run worked, in `~/.carl/schedules.json`; it does not send the result to a chat. Nobody is there to approve, so an agent on a schedule cannot run risky commands. A command you schedule yourself runs without asking.
