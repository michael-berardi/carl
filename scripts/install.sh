#!/bin/sh
# Carl installer for macOS and Linux:
#   curl -fsSL https://github.com/michael-berardi/carl/releases/latest/download/install.sh | sh
#
# Installs the native Clack Carl binary (zero Node.js runtime, ~600 KB), checks its SHA-256
# against SHA256SUMS, and links `carl` into ~/.local/bin (or $CARL_BIN_DIR).
#
# Layout:
#   $CARL_HOME/app/release-<version>/carl
#   $CARL_HOME/app/current -> release-<version>
#   $CARL_BIN_DIR/carl     -> $CARL_HOME/app/current/carl
#
# Environment:
#   CARL_HOME         (default ~/.carl)
#   CARL_BIN_DIR      (default ~/.local/bin)
#   CARL_VERSION      (default latest, e.g. 1.0.0)
#   CARL_RELEASE_BASE (override download base URL, used by tests)
set -eu

REPO="michael-berardi/carl"
HOME_DIR="${CARL_HOME:-$HOME/.carl}"
case "$HOME_DIR" in /*) ;; *) HOME_DIR="$(pwd)/$HOME_DIR" ;; esac
APP="$HOME_DIR/app"
BIN_DIR="${CARL_BIN_DIR:-$HOME/.local/bin}"
case "$BIN_DIR" in /*) ;; *) BIN_DIR="$(pwd)/$BIN_DIR" ;; esac

if [ -n "${CARL_RELEASE_BASE:-}" ]; then BASE="$CARL_RELEASE_BASE"
elif [ -n "${CARL_VERSION:-}" ]; then BASE="https://github.com/$REPO/releases/download/v${CARL_VERSION#v}"
else BASE="https://github.com/$REPO/releases/latest/download"; fi

say() { printf '%s\n' "$*"; }
die() { printf 'carl install: %s\n' "$*" >&2; exit 1; }

if command -v curl >/dev/null 2>&1; then fetch() { curl -fsSL --retry 3 -o "$2" "$1" || die "download failed: $1"; }
elif command -v wget >/dev/null 2>&1; then fetch() { wget -q -O "$2" "$1" || die "download failed: $1"; }
else die "needs curl or wget"; fi
command -v tar >/dev/null 2>&1 || die "needs tar"

if command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else die "needs sha256sum or shasum"; fi

platform_asset() {
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os:$arch" in
    Darwin:arm64|Darwin:aarch64) echo "carl-macos-arm64.tar.gz" ;;
    Darwin:x86_64)               echo "carl-macos-x86_64.tar.gz" ;;
    Linux:aarch64|Linux:arm64)   echo "carl-linux-arm64.tar.gz" ;;
    Linux:x86_64)                echo "carl-linux-x86_64.tar.gz" ;;
    *) die "unsupported platform: $os/$arch (build from source with Clack: clack build --release)" ;;
  esac
}

expect_sum() {
  want=$(awk -v n="$2" '{ f=$2; sub(/^\*/, "", f); if (f == n) print $1 }' "$3")
  [ -n "$want" ] || die "no checksum for $2 in SHA256SUMS"
  got=$(sha256 "$1")
  [ "$got" = "$want" ] || die "checksum mismatch for $2 (expected $want, got $got)"
}

main() {
  ASSET="$(platform_asset)"
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/carl-install.XXXXXX") || die "cannot create temp folder"
  trap 'rm -rf "$TMP"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  say "Downloading Carl ($ASSET)..."
  fetch "$BASE/SHA256SUMS" "$TMP/SHA256SUMS"
  fetch "$BASE/$ASSET" "$TMP/$ASSET"
  expect_sum "$TMP/$ASSET" "$ASSET" "$TMP/SHA256SUMS"

  mkdir -p "$TMP/unpack"
  tar -xzf "$TMP/$ASSET" -C "$TMP/unpack"
  BIN_SRC="$TMP/unpack/carl"
  [ -f "$BIN_SRC" ] || BIN_SRC="$(find "$TMP/unpack" -maxdepth 2 -name carl -type f | head -n 1)"
  [ -f "$BIN_SRC" ] || die "archive did not contain a carl binary"
  chmod 0755 "$BIN_SRC"

  VER="$("$BIN_SRC" --version 2>/dev/null | awk '{print $2}' | head -n 1 || true)"
  [ -n "$VER" ] || VER="${CARL_VERSION:-1.0.1}"

  mkdir -p "$APP" "$BIN_DIR"
  chmod 0700 "$HOME_DIR" 2>/dev/null || true

  DEST="$APP/release-$VER"
  STAGE="$APP/.stage-$VER.$$"
  rm -rf "$STAGE"
  mkdir -p "$STAGE"
  cp "$BIN_SRC" "$STAGE/carl"
  chmod 0755 "$STAGE/carl"
  rm -rf "$DEST"
  mv "$STAGE" "$DEST"

  # Replace directory symlink safely on both BSD/macOS and GNU/Linux
  # (`mv -f` onto a symlink-to-dir moves inside the target dir on BSD).
  ln -sfn "$DEST" "$APP/current"
  ln -sfn "$APP/current/carl" "$BIN_DIR/carl"

  INSTALLED="$("$BIN_DIR/carl" --version)"
  say "Installed $INSTALLED -> $BIN_DIR/carl (zero Node.js runtime)"
  case ":${PATH:-}:" in
    *":$BIN_DIR:"*) ;;
    *) say "Add $BIN_DIR to your PATH, then run: carl setup" ;;
  esac
}

main "$@"
