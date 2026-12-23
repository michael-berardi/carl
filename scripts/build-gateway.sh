#!/usr/bin/env bash
# Builds carl.tar.gz, the Node.js gateway of the current commit, into <out>. `carl update` of a gateway downloads it, so a
# release without it leaves every gateway on its old version (1.0.0 to 1.0.15 did).
# Usage: scripts/build-gateway.sh <out-dir>   (from a checkout without changes)
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="$1"; mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
fail() { echo "build-gateway: $1" >&2; exit 1; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || fail "the checkout has changes; commit them first"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' clack.toml | head -n 1)"
[ "$(node -p "require('./package.json').version")" = "$VERSION" ] || fail "package.json and clack.toml name different versions"
COMMIT="$(git rev-parse HEAD)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/carl-gateway.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
quiet_npm() { npm ci --ignore-scripts --no-audit --no-fund --loglevel=error "$@" >"$WORK/npm.log" 2>&1 || { cat "$WORK/npm.log" >&2; fail "npm ci failed"; }; }

mkdir "$WORK/stage" "$WORK/trial"
git archive --format=tar HEAD | tar -x -C "$WORK/stage"
( cd "$WORK/stage" && quiet_npm && node scripts/build-dist.mjs )
# The tests and the source of the native binary are not part of a running gateway.
rm -rf "$WORK/stage/node_modules" "$WORK/stage/test" "$WORK/stage/clack" "$WORK/stage/clack.toml" "$WORK/stage/.gitleaksignore"
printf '%s\n' "$COMMIT" >"$WORK/stage/COMMIT"
( cd "$WORK/stage" && find . -mindepth 1 | LC_ALL=C sort | sed 's|^\./||' ) >"$WORK/list"
if tar --version 2>/dev/null | grep -qi gnu; then
  tar -C "$WORK/stage" --owner=0 --group=0 --numeric-owner --no-recursion -czf "$OUT/carl.tar.gz" -T "$WORK/list"
else
  COPYFILE_DISABLE=1 tar -C "$WORK/stage" --uid 0 --gid 0 --uname root --gname root --no-xattrs --no-recursion -czf "$OUT/carl.tar.gz" -T "$WORK/list"
fi

# The archive must start the way `carl update` starts it: unpacked, with its runtime dependencies only.
tar -xzf "$OUT/carl.tar.gz" -C "$WORK/trial"
( cd "$WORK/trial" && quiet_npm --omit=dev )
got="$(env -i HOME="$WORK" CARL_HOME="$WORK/home" PATH="$PATH" "$WORK/trial/bin/carl" --version 2>&1)" || fail "the gateway does not start: $got"
[ "$got" = "$VERSION ($COMMIT)" ] || fail "the gateway reports '$got', not $VERSION ($COMMIT)"
echo "built $OUT/carl.tar.gz: gateway $got"
