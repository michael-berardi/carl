<!-- update-contract: v1 -->

# Updates

Carl installs a newer release in one step. It does not check or install on its own.

- `carl update` downloads the newest release for your platform, checks its SHA-256 against the release's `SHA256SUMS` and that it starts, and replaces the `carl` command with one rename. A failed or changed download, a full disk, or an update you stop before the replacement leaves the current one in place; except for the last, the cause is named.
- `carl update --check` only reports. Exit code `0`: up to date, `10`: an update is available, `1`: the check failed.
- `carl update --rollback` brings back the copy from before the last update.

It asks GitHub only when you run `carl update`, with or without `--check`, or press **Check now** in the web app: one anonymous request with `User-Agent: carl-update-check`, and for an update two downloads with `curl`. `CARL_NO_UPDATE_CHECK=1` turns all of it off. Releases 1.0.0 to 1.0.14 cannot update themselves; run the [install command](../README.md#install) once.

## Coming from the Node.js gateway

Releases up to 1.0.32 also had a Node.js gateway. It is gone, and a gateway cannot update itself to a newer release. Stop it, run the [install command](../README.md#install) and start `carl gateway`. Settings in `~/.carl` stay. The [changelog](../CHANGELOG.md) lists what the native program does not do.
