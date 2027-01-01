# Carl — Agent & Maintainer Rules

- **Pure Clack 0.10.13.** Sources are in `clack/`, the static web app in `portal/` (embedded by `scripts/sync-portal-assets.py`). No second implementation and no package-manager dependencies.
- **Gauss** is the agent Carl runs. It is installed separately and must offer `--tool-gate`; `carl doctor` checks this.
- Keep Carl **private, free, and neutral**: no built-in model choice, no personal, client or internal names, no telemetry (`clack/tests/test_carl_clack.sh` enforces this).
- Verify before committing: the commands in [CONTRIBUTING.md](CONTRIBUTING.md).
- A release is built with `scripts/build-release.sh` (signed macOS arm64, static Linux arm64 and x86_64). Keep `clack.toml`, `clack/clack.toml`, `clack/src/util.cl` and `CHANGELOG.md` on one version.
