#!/usr/bin/env bash
# Build, verify, codesign (macOS), and package the release assets of Carl: the native binary and the Node.js gateway.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

CLACK="${CLACK_BIN:-$(command -v clack || echo "$HOME/.local/bin/clack")}"
[ -x "$CLACK" ] || { echo "clack binary not found (set CLACK_BIN)" >&2; exit 1; }

VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' clack.toml | head -n 1)"
[ -n "$VERSION" ] || { echo "could not read version from clack.toml" >&2; exit 1; }

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS:$ARCH" in
  Darwin:arm64|Darwin:aarch64) PLAT="macos-arm64" ;;
  Darwin:x86_64)               PLAT="macos-x86_64" ;;
  Linux:aarch64|Linux:arm64)   PLAT="linux-arm64" ;;
  Linux:x86_64)                PLAT="linux-x86_64" ;;
  *) echo "unsupported platform $OS/$ARCH" >&2; exit 1 ;;
esac

# The runtime names its source files in panics, so a cache under the home folder would put the builder's name in the binary.
export CLACK_CACHE_DIR="${CLACK_CACHE_DIR:-/tmp/clack-cache-carl}" MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.0}"

OUT="${1:-$ROOT/dist-release}"
rm -rf "$OUT"
mkdir -p "$OUT/stage"

echo "=== Syncing web app static assets ==="
python3 scripts/sync-portal-assets.py

echo "=== Verifying contracts (strict) & running unit tests ==="
"$CLACK" verify --strict "$ROOT"
"$CLACK" test "$ROOT"

echo "=== Building native release binary: carl $VERSION ($PLAT) ==="
# "." and not "$ROOT": the compiler writes the source paths it is given into the binary.
"$CLACK" build --release -o "$OUT/stage/carl" .
chmod 0755 "$OUT/stage/carl"

if [ "$OS" = "Darwin" ]; then
  SIGN_ID="${CARL_CODESIGN_ID:-$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -n 1 || true)}"
  if [ -n "$SIGN_ID" ]; then
    echo "=== Signing with $SIGN_ID ==="
    codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$OUT/stage/carl"
    codesign --verify --strict --verbose=2 "$OUT/stage/carl"
  else
    echo "=== No Developer ID Application identity found; leaving linker ad-hoc signature ==="
  fi
fi

"$OUT/stage/carl" --version
if strings -a "$OUT/stage/carl" | grep -F "$HOME" >/dev/null; then echo "the binary contains $HOME" >&2; exit 1; fi

TAR_VER="carl-${VERSION}-${PLAT}.tar.gz"
TAR_CANON="carl-${PLAT}.tar.gz"
tar -C "$OUT/stage" -czf "$OUT/$TAR_VER" carl
cp "$OUT/$TAR_VER" "$OUT/$TAR_CANON"

# Source tarball for reproducibility / Linux builds
git archive --format=tar.gz --prefix="carl-${VERSION}/" HEAD -o "$OUT/carl-v${VERSION}.tar.gz"

echo "=== Building the Node.js gateway (carl.tar.gz) ==="
bash scripts/build-gateway.sh "$OUT"

cp scripts/install.sh "$OUT/install.sh"
cp scripts/install.ps1 "$OUT/install.ps1"
chmod 0755 "$OUT/install.sh"

(
  cd "$OUT"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$TAR_VER" "$TAR_CANON" "carl-v${VERSION}.tar.gz" carl.tar.gz install.sh install.ps1 > SHA256SUMS
  else
    shasum -a 256 "$TAR_VER" "$TAR_CANON" "carl-v${VERSION}.tar.gz" carl.tar.gz install.sh install.ps1 > SHA256SUMS
  fi
)

# Every file the README tells people to download must be in this release.
# shellcheck disable=SC2013
for f in $(sed -n 's#.*releases/latest/download/\([A-Za-z0-9._-]*\).*#\1#p' README.md | sort -u); do
  [ -f "$OUT/$f" ] || { echo "README.md links to $f, which this release does not have" >&2; exit 1; }
done

# The installer must install this archive, twice, and refuse a changed one.
fail() { echo "build-release: $1" >&2; exit 1; }
WORK="$(mktemp -d "${TMPDIR:-/tmp}/carl-release.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
FILES="$(cd "$OUT" && pwd)"
trial() { env -i HOME="$WORK/home" TMPDIR="$WORK" PATH=/usr/bin:/bin:/usr/sbin CARL_RELEASE_BASE="file://$1" sh "$FILES/install.sh" >"$WORK/log" 2>&1; }
mkdir "$WORK/home" "$WORK/bad"
if ! trial "$FILES" || ! trial "$FILES"; then cat "$WORK/log" >&2; fail "install.sh cannot install this release"; fi
[ "$("$WORK/home/.local/bin/carl" --version)" = "carl $VERSION" ] || fail "install.sh installed another version"
cp "$OUT/$TAR_VER" "$OUT/SHA256SUMS" "$WORK/bad/"; printf x >> "$WORK/bad/$TAR_VER"
if trial "$WORK/bad"; then fail "install.sh accepted a changed archive"; fi

rm -rf "$OUT/stage"
echo "=== Built release assets in $OUT ==="
ls -lh "$OUT"
cat "$OUT/SHA256SUMS"
