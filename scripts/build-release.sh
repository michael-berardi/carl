#!/bin/sh
# Builds every file of a release into dist/release: the signed carl-<version>-macos-arm64.tar.gz, the Linux
# archives, install.sh, install.ps1 and SHA256SUMS. Then it installs from that folder into a throwaway HOME, so a
# release whose installer does not match its archive never gets out. Release only what this script built:
#   scripts/build-release.sh && gh release create v<version> dist/release/*
# Environment: NOTARYTOOL_PROFILE (a notarytool keychain profile), CLACK_BIN, CODESIGN_IDENTITY (default: the
# Developer ID Application identity in the keychain), SKIP_LINUX=1 (trial without Linux), ALLOW_UNSIGNED=1
# (a local trial build). Neither trial setting is ever for a release.
set -eu
cd "$(dirname "$0")/.."
NAME=carl
PACKAGE=clack
OUT=dist/release
die() { printf 'build-release: %s\n' "$*" >&2; exit 1; }

[ -z "$(git status --porcelain --untracked-files=no)" ] || die "the working tree has changes; build from a clean checkout"
[ "$(uname -s) $(uname -m)" = "Darwin arm64" ] || die "releases are built on a Mac with Apple silicon"
CLACK="${CLACK_BIN:-$(command -v clack)}" || die "needs clack (or set CLACK_BIN)"
VERSION=$(sed -n 's/^version = "\([0-9.]*\)".*/\1/p' "$PACKAGE/clack.toml" | head -n 1)
[ -n "$VERSION" ] || die "cannot read the version from $PACKAGE/clack.toml"

# Run on the macOS the README names, not only on the builder's. The compiler writes its cache path into the binary,
# so a cache under the home folder would publish the builder's name.
export MACOSX_DEPLOYMENT_TARGET=14.0 CLACK_CACHE_DIR="${CLACK_CACHE_DIR:-/tmp/clack-cache-$NAME}"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/$NAME-release.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
rm -rf "$OUT"; mkdir -p "$OUT" "$WORK/stage"
python3 scripts/sync-portal-assets.py
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "clack/src/portal_assets.cl was stale; commit it"
"$CLACK" verify --strict "$PACKAGE"
"$CLACK" test "$PACKAGE"
"$CLACK" build --release -o "$WORK/stage/$NAME" "$PACKAGE"
BIN="$WORK/stage/$NAME"
if [ "${ALLOW_UNSIGNED:-}" != 1 ]; then
  ID="${CODESIGN_IDENTITY:-$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -n 1)}"
  [ -n "$ID" ] || die "no Developer ID Application identity in the keychain; set CODESIGN_IDENTITY"
  codesign --force --options runtime --timestamp --identifier "$NAME" --sign "$ID" "$BIN"
  codesign --verify --strict "$BIN"
  if [ -n "${NOTARYTOOL_PROFILE:-}" ]; then
    ditto -c -k "$BIN" "$WORK/notarize.zip"
    xcrun notarytool submit "$WORK/notarize.zip" --keychain-profile "$NOTARYTOOL_PROFILE" --wait
    spctl -a -t install "$BIN" || die "the program is not accepted by Gatekeeper after notarization"
  fi
fi
got=$("$BIN" --version)
[ "$got" = "$NAME $VERSION" ] || die "the binary reports '$got', clack.toml says $VERSION"
if strings -a "$BIN" | grep -qF "$HOME"; then die "the binary contains the path $HOME"; fi

ARCHIVE="$NAME-$VERSION-macos-arm64.tar.gz"
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$OUT/$ARCHIVE" -C "$WORK/stage" "$NAME"
# Linux, for both CPUs, built and tested in a Linux container.
if [ "${SKIP_LINUX:-}" != 1 ]; then
  scripts/build-linux.sh "$WORK/linux"
  for arch in arm64 x86_64; do
    COPYFILE_DISABLE=1 tar --no-xattrs -czf "$OUT/$NAME-$VERSION-linux-$arch.tar.gz" -C "$WORK/linux/$arch" "$NAME"
  done
fi

cp scripts/install.sh scripts/install.ps1 "$OUT/"
( cd "$OUT" && shasum -a 256 *.tar.gz install.sh install.ps1 > SHA256SUMS )

# Every file the README tells people to download must be in this release.
# shellcheck disable=SC2013
for f in $(sed -n 's#.*carl/releases/latest/download/\([A-Za-z0-9._-]*\).*#\1#p' README.md | sort -u); do
  [ -f "$OUT/$f" ] || die "README.md links to $f, which this release does not have"
done

# The installer must install this archive, twice, and refuse a changed one.
trial() { env -i HOME="$WORK/home" TMPDIR="$WORK" PATH=/usr/bin:/bin:/usr/sbin CARL_RELEASE_BASE="file://$1" sh "$OUT/install.sh" >"$WORK/log" 2>&1; }
mkdir "$WORK/home" "$WORK/bad"
if ! trial "$PWD/$OUT" || ! trial "$PWD/$OUT"; then cat "$WORK/log" >&2; die "install.sh cannot install this release"; fi
[ "$("$WORK/home/.local/bin/$NAME" --version)" = "$NAME $VERSION" ] || die "install.sh installed another version"
cp "$OUT"/* "$WORK/bad/"; printf x >> "$WORK/bad/$ARCHIVE"
if trial "$WORK/bad"; then die "install.sh accepted a changed archive"; fi
if [ "${SKIP_LINUX:-}" != 1 ]; then
  # Linack on a Mac when it is installed, else Docker. LINUX_RUNNER=docker or linack chooses.
  RUNNER="${LINUX_RUNNER:-}"
  if [ -z "$RUNNER" ]; then
    RUNNER=docker
    if [ "$(uname -s)" = Darwin ] && command -v linack >/dev/null 2>&1; then RUNNER=linack; fi
  fi
  "$RUNNER" run --rm -v "$PWD/$OUT:/release:ro" -e CARL_RELEASE_BASE=file:///release alpine:3.20 sh -euc \
    'apk add -q --no-cache curl; sh /release/install.sh >/dev/null; [ "$("$HOME/.local/bin/'"$NAME"'" --version)" = "'"$NAME $VERSION"'" ]' ||
    die "install.sh cannot install this release on Linux"
fi
echo "Release files in $OUT:"; cat "$OUT/SHA256SUMS"
if [ "${ALLOW_UNSIGNED:-}" = 1 ] || [ "${SKIP_LINUX:-}" = 1 ]; then echo "TRIAL build: do not publish it"; exit 0; fi
echo "Publish with: gh release create v$VERSION $OUT/*"
