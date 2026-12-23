#!/bin/sh
# Carl installer:
#   curl -fsSL https://github.com/michael-berardi/carl/releases/latest/download/install.sh | sh
#
# Finds the native Carl archive for this machine in SHA256SUMS, checks its SHA-256 before anything is
# installed, and links `carl` into ~/.local/bin. No sudo, no shell-profile edits; re-running upgrades in place.
#
# Layout:
#   $CARL_HOME/app/release-<version>/carl
#   $CARL_HOME/app/current -> release-<version>
#   $CARL_BIN_DIR/carl     -> $CARL_HOME/app/current/carl
#
# A Node.js gateway installed there keeps running: when `current` is one, that link stays, and the command links to
# release-<version>/carl directly. The gateway updates itself.
#
# Environment:
#   CARL_HOME         (default ~/.carl)
#   CARL_BIN_DIR      (default ~/.local/bin)
#   CARL_VERSION      (default latest, e.g. 1.0.13)
#   CARL_RELEASE_BASE (override download base URL, used by tests)
set -eu

REPO="https://github.com/michael-berardi/carl"
HOME_DIR="${CARL_HOME:-$HOME/.carl}"
case "$HOME_DIR" in /*) ;; *) HOME_DIR="$(pwd)/$HOME_DIR" ;; esac
APP="$HOME_DIR/app"
BIN_DIR="${CARL_BIN_DIR:-$HOME/.local/bin}"
case "$BIN_DIR" in /*) ;; *) BIN_DIR="$(pwd)/$BIN_DIR" ;; esac
if [ -n "${CARL_RELEASE_BASE:-}" ]; then BASE="$CARL_RELEASE_BASE"
elif [ -n "${CARL_VERSION:-}" ]; then BASE="$REPO/releases/download/v${CARL_VERSION#v}"
else BASE="$REPO/releases/latest/download"; fi

say() { printf '%s\n' "$*"; }
die() { printf 'carl install: %s\n' "$*" >&2; exit 1; }

if command -v curl >/dev/null 2>&1; then fetch() { curl -fsSL --retry 3 -o "$2" "$1" || die "download failed: $1; nothing was installed"; }
elif command -v wget >/dev/null 2>&1; then fetch() { wget -q -O "$2" "$1" || die "download failed: $1; nothing was installed"; }
else die "needs curl or wget"; fi
command -v tar >/dev/null 2>&1 || die "needs tar"
if command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else die "needs sha256sum or shasum"; fi

# make_tmp <name> [stage-path...]: the download folder. It and the stage paths are removed however the script ends.
make_tmp() {
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/$1-install.XXXXXX") || die "cannot create a temporary folder"
  STAGE1="${2:-$TMP}"; STAGE2="${3:-$TMP}"
  trap 'rm -rf "$TMP" "$STAGE1" "$STAGE2"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

# The platform part of the archive names: macos-arm64, linux-x86_64, ...
platform() {
  os=$(uname -s); arch=$(uname -m)
  case "$os" in
    Darwin) os=macos
      # A shell under Rosetta reports x86_64 on Apple silicon.
      if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi ;;
    Linux) os=linux ;;
  esac
  case "$arch" in aarch64) arch=arm64 ;; amd64) arch=x86_64 ;; esac
  PLATFORM="$os-$arch"
}

# expect <file> <name>: the file's SHA-256 must equal the line for <name> in SHA256SUMS.
expect() {
  want=$(awk -v n="$2" '{ f=$2; sub(/^\*/, "", f); if (f == n) { print tolower($1); exit } }' "$TMP/SHA256SUMS")
  case "$want" in *[!0-9a-f]*) want="" ;; esac
  [ "${#want}" = 64 ] || die "no valid checksum for $2 in SHA256SUMS; nothing was installed"
  got=$(sha256 "$1")
  [ "$got" = "$want" ] || die "checksum mismatch for $2; nothing was installed (expected $want, got $got)"
}

# get_archive <name>: find <name>-<version>-<platform>.tar.gz in SHA256SUMS, download, check and unpack it in $TMP/x.
get_archive() {
  platform
  say "Downloading $1 for $PLATFORM..."
  fetch "$BASE/SHA256SUMS" "$TMP/SHA256SUMS"
  ASSET=$(awk -v p="$1-" -v s="-$PLATFORM.tar.gz" '
    { f=$2; sub(/^\*/, "", f); n=length(f)-length(p)-length(s)
      if (n > 0 && index(f, p) == 1 && substr(f, length(p)+n+1) == s) {
        v=substr(f, length(p)+1, n)
        if (v ~ /^[0-9]+\.[0-9]+\.[0-9]+$/) { print f; exit } } }' "$TMP/SHA256SUMS")
  if [ -z "$ASSET" ]; then
    has=$(awk '{ f=$2; sub(/^\*/, "", f); if (f ~ /\.(tar\.gz|zip)$/) printf "%s%s", (c++ ? ", " : ""), f }' "$TMP/SHA256SUMS")
    die "this release has no build for $PLATFORM (SHA256SUMS lists: ${has:-no archive}); build from source: $REPO. Nothing was installed"
  fi
  VERSION=${ASSET#"$1-"}; VERSION=${VERSION%"-$PLATFORM.tar.gz"}
  # Stay on this version even if a newer release appears between the two downloads.
  case "$BASE" in */releases/latest/download) BASE="$REPO/releases/download/v$VERSION" ;; esac
  fetch "$BASE/$ASSET" "$TMP/$ASSET"
  expect "$TMP/$ASSET" "$ASSET"
  mkdir "$TMP/x"
  tar -xzf "$TMP/$ASSET" -C "$TMP/x" || die "cannot unpack $ASSET; nothing was installed"
}

# tool_copy <file> <command>: true when nothing is there, or a plain copy of the tool itself (`<command> <version>`).
tool_copy() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then return 0; fi
  if [ -L "$1" ] || [ ! -f "$1" ] || [ ! -x "$1" ]; then return 1; fi
  case "$("$1" --version 2>/dev/null </dev/null || true)" in "$2 "[0-9]*.[0-9]*.[0-9]*) return 0 ;; esac
  return 1
}

path_hint() {
  case ":${PATH:-}:" in *":$BIN_DIR:"*) ;; *) say "Add $BIN_DIR to your PATH:  export PATH=\"$BIN_DIR:\$PATH\"" ;; esac
}

# swap_link <target> <link>: rename a fresh link over the old one.
swap_link() {
  rm -f "$2.tmp.$$"
  ln -s "$1" "$2.tmp.$$" || die "cannot create a link in $(dirname "$2")"
  if mv -fT "$2.tmp.$$" "$2" 2>/dev/null || mv -fh "$2.tmp.$$" "$2" 2>/dev/null; then return 0; fi
  if rm -f "$2" && mv "$2.tmp.$$" "$2"; then return 0; fi
  rm -f "$2.tmp.$$"; die "cannot update the link $2"
}

# own_command <file>: a link or wrapper from this installer (0.x wrote a wrapper that runs $APP/current/bin/carl).
own_command() {
  if [ -L "$1" ]; then case "$(readlink "$1")" in "$APP"/*) return 0 ;; esac; return 1; fi
  [ -f "$1" ] && [ "$(head -c 2 "$1")" = '#!' ] && grep -qF "$APP/" "$1"
}

main() {
  CMD="$BIN_DIR/carl"
  STAGE="$APP/.stage.$$"
  make_tmp carl "$STAGE"
  get_archive carl

  BIN="$TMP/x/carl"
  [ -f "$BIN" ] || die "$ASSET has no carl binary inside; nothing was installed"
  chmod 0755 "$BIN"
  got=$("$BIN" --version 2>&1 </dev/null) || die "the downloaded binary does not run on this machine: $got; nothing was installed"
  [ "$got" = "carl $VERSION" ] || die "the downloaded binary reports '$got', not carl $VERSION; nothing was installed"

  # Refuse before changing anything: only our own link or wrapper, or a plain copy of Carl (`carl update` writes one).
  own_command "$CMD" || tool_copy "$CMD" carl ||
    die "$CMD is not a copy of Carl, so it was left alone and nothing was installed; move it away or set CARL_BIN_DIR"
  if [ -e "$APP/current" ] && [ ! -L "$APP/current" ]; then die "$APP/current is not a link; move it away. Nothing was installed"; fi

  mkdir -p "$APP" "$BIN_DIR" || die "cannot create $APP or $BIN_DIR"
  chmod 0700 "$HOME_DIR" 2>/dev/null || true
  DEST="$APP/release-$VERSION"
  mkdir "$STAGE"
  cp "$BIN" "$STAGE/carl" || die "cannot write to $APP"
  # Same version again: replace the binary with one rename, so a running or starting Carl never misses it.
  if [ -d "$DEST" ]; then mv -f "$STAGE/carl" "$DEST/carl"; else mv "$STAGE" "$DEST"; fi || die "cannot write $DEST"
  if [ -f "$APP/current/dist/main.js" ] || [ -f "$APP/current/src/main.ts" ]; then
    swap_link "$DEST/carl" "$CMD"
    say "The gateway in $APP/current stays as it is; update it with: $APP/current/bin/carl update"
  else
    swap_link "$DEST" "$APP/current"
    swap_link "$APP/current/carl" "$CMD"
  fi

  got=$("$CMD" --version 2>&1 </dev/null) || die "the installed command does not run: $got"
  say "$got installed ($CMD)."
  path_hint
  say "Next: carl setup"
}

main "$@"
