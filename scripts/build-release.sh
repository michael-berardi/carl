#!/usr/bin/env bash
# Build, verify, codesign (macOS), and package Carl native Clack release assets.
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

OUT="${1:-$ROOT/dist-release}"
rm -rf "$OUT"
mkdir -p "$OUT/stage"

echo "=== Syncing web app static assets ==="
python3 scripts/sync-portal-assets.py

echo "=== Verifying contracts (strict) & running unit tests ==="
"$CLACK" verify --strict "$ROOT"
"$CLACK" test "$ROOT"

echo "=== Building native release binary: carl $VERSION ($PLAT) ==="
"$CLACK" build --release -o "$OUT/stage/carl" "$ROOT"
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

TAR_VER="carl-${VERSION}-${PLAT}.tar.gz"
TAR_CANON="carl-${PLAT}.tar.gz"
tar -C "$OUT/stage" -czf "$OUT/$TAR_VER" carl
cp "$OUT/$TAR_VER" "$OUT/$TAR_CANON"

# Source tarball for reproducibility / Linux builds
git archive --format=tar.gz --prefix="carl-${VERSION}/" HEAD -o "$OUT/carl-v${VERSION}.tar.gz"

cp scripts/install.sh "$OUT/install.sh"
cp scripts/install.ps1 "$OUT/install.ps1"
chmod 0755 "$OUT/install.sh"

(
  cd "$OUT"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$TAR_VER" "$TAR_CANON" "carl-v${VERSION}.tar.gz" install.sh install.ps1 > SHA256SUMS
  else
    shasum -a 256 "$TAR_VER" "$TAR_CANON" "carl-v${VERSION}.tar.gz" install.sh install.ps1 > SHA256SUMS
  fi
)

rm -rf "$OUT/stage"
echo "=== Built release assets in $OUT ==="
ls -lh "$OUT"
cat "$OUT/SHA256SUMS"
