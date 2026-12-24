#!/usr/bin/env sh
# XiaoxingBot Gateway V1 — Zero-Clone Remote Bootstrapper (Linux / macOS).
#
# Usage:
#   # 1. Interactive guided installation (default: install CLI + choose DSH stable/dev + plugin suite + auto-update):
#   curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | sh
#
#   # 2. Non-interactive one-command setup (DSH Web + full Xiaoxing suite + start):
#   curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | sh -s -- setup --mode web --channel stable --plugins full --start
#
#   # 3. Install standalone CLI only (skip interactive setup wizard):
#   curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | XIAOXING_CLI_ONLY=1 sh
#
# Environment overrides (mirrors / offline / custom install directory):
#   XIAOXING_CLI_DIR       Target directory for standalone deploy scripts (default: ${DSH_HOME:-$HOME/.dsh}/xiaoxing/cli)
#   XIAOXING_REPO          GitHub owner/repo (default: xiaoxing-nya/xiaoxing-gateway-dsh)
#   XIAOXING_REF           Branch or tag ref (default: main)
#   XIAOXING_ARCHIVE_URL   Direct .tar.gz URL or local file path (overrides GitHub download)
#   XIAOXING_NODE          Explicit Node.js binary path
#   XIAOXING_AUTO_NODE     Set to 0 to disable automatic portable Node.js v24 installation (default: 1)
#   XIAOXING_NODE_VERSION  Node.js release folder/version (default: latest-v24.x, e.g. v24.24.0)
#   XIAOXING_NODE_MIRROR   Base dist URL for official Node.js binaries (default: https://nodejs.org/dist)
#   XIAOXING_NODE_ARCHIVE  Offline local .tar.gz Node.js archive path (skips network download)
#   XIAOXING_NO_MODIFY_PATH Set to 1 to skip updating shell profile rc with ~/.local/bin
#   XIAOXING_CLI_ONLY      Set to 1 to install standalone CLI only without launching the setup wizard
#   XIAOXING_NONINTERACTIVE Set to 1 to skip interactive wizard prompts when no arguments are supplied

set -eu

REPO="${XIAOXING_REPO:-xiaoxing-nya/xiaoxing-gateway-dsh}"
REF="${XIAOXING_REF:-main}"
DSH_HOME_RESOLVED="${DSH_HOME:-$HOME/.dsh}"
CLI_DIR="${XIAOXING_CLI_DIR:-$DSH_HOME_RESOLVED/xiaoxing/cli}"
RUNTIME_NODE_DIR="$DSH_HOME_RESOLVED/xiaoxing/runtime/node"
ARCHIVE_URL="${XIAOXING_ARCHIVE_URL:-https://github.com/$REPO/archive/$REF.tar.gz}"
AUTO_NODE="${XIAOXING_AUTO_NODE:-1}"
NODE_MIRROR="${XIAOXING_NODE_MIRROR:-https://nodejs.org/dist}"
NODE_VERSION="${XIAOXING_NODE_VERSION:-latest-v24.x}"

TMP_DIR=""
NODE_EXTRACT_PARENT=""
cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
  TMP_DIR=""
  if [ -n "$NODE_EXTRACT_PARENT" ] && [ -d "$NODE_EXTRACT_PARENT" ]; then
    rm -rf "$NODE_EXTRACT_PARENT"
  fi
  NODE_EXTRACT_PARENT=""
}
trap cleanup EXIT INT TERM

log() {
  printf '[xiaoxing-install] %s\n' "$*" >&2
}

fail() {
  printf '[xiaoxing-install] ERROR: %s\n' "$*" >&2
  exit 1
}

fetch_url() {
  URL="$1"
  DEST="$2"
  case "$URL" in
    file://*)
      SRC_PATH="${URL#file://}"
      [ -f "$SRC_PATH" ] || fail "Local file not found: $SRC_PATH"
      cp "$SRC_PATH" "$DEST"
      return 0
      ;;
  esac
  if [ -f "$URL" ]; then
    cp "$URL" "$DEST"
    return 0
  fi
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$URL" -o "$DEST" || fail "Failed to download $URL"
    return 0
  fi
  if command -v wget >/dev/null 2>&1; then
    wget -qO "$DEST" "$URL" || fail "Failed to download $URL"
    return 0
  fi
  fail "Neither curl nor wget is available to download $URL"
}

compute_sha256() {
  FILE="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$FILE" | awk '{print $1}'
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$FILE" | awk '{print $1}'
    return 0
  fi
  if command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$FILE" | awk '{print $NF}'
    return 0
  fi
  fail "No SHA-256 checksum tool (sha256sum, shasum, or openssl) was found to verify downloads."
}

node_version_compatible() {
  BIN="$1"
  VER="$("$BIN" -v 2>/dev/null || true)"
  VER="${VER#v}"
  VER="${VER%%-*}"
  VER="${VER%%+*}"
  case "$VER" in
    *[!0-9.]*|'') return 1 ;;
    *.*.*) ;;
    *) return 1 ;;
  esac
  MAJOR=$(printf '%s' "$VER" | cut -d. -f1)
  MINOR=$(printf '%s' "$VER" | cut -d. -f2)
  PATCH=$(printf '%s' "$VER" | cut -d. -f3)
  [ -n "$MAJOR" ] && [ -n "$MINOR" ] && [ -n "$PATCH" ] || return 1
  # Matches DSH engines.node: ^24.22.3 || >=26.13.1
  if [ "$MAJOR" -eq 24 ]; then
    if [ "$MINOR" -gt 22 ]; then return 0; fi
    if [ "$MINOR" -eq 22 ] && [ "$PATCH" -ge 3 ]; then return 0; fi
    return 1
  fi
  if [ "$MAJOR" -eq 26 ]; then
    if [ "$MINOR" -gt 13 ]; then return 0; fi
    if [ "$MINOR" -eq 13 ] && [ "$PATCH" -ge 1 ]; then return 0; fi
    return 1
  fi
  if [ "$MAJOR" -gt 26 ]; then
    return 0
  fi
  return 1
}

detect_node_platform_target() {
  OS_RAW="$(uname -s)"
  ARCH_RAW="$(uname -m)"
  case "$OS_RAW" in
    Linux)
      if command -v ldd >/dev/null 2>&1; then
        if ldd --version 2>&1 | grep -qi musl; then
          fail "Alpine/musl Linux detected: official portable Node.js tarballs require glibc. Please install Node.js >= 24 via your package manager (e.g. apk add nodejs npm) and re-run."
        fi
      fi
      OS_TAG="linux"
      ;;
    Darwin)
      OS_TAG="darwin"
      ;;
    *)
      fail "Automatic Node.js download is not supported on OS \"$OS_RAW\". Please install Node.js >= 24.22.3 manually or set XIAOXING_NODE."
      ;;
  esac
  case "$ARCH_RAW" in
    x86_64|amd64) ARCH_TAG="x64" ;;
    aarch64|arm64) ARCH_TAG="arm64" ;;
    *)
      fail "Automatic Node.js download is not supported on architecture \"$ARCH_RAW\". Please install Node.js >= 24.22.3 manually or set XIAOXING_NODE."
      ;;
  esac
  printf '%s-%s' "$OS_TAG" "$ARCH_TAG"
}

install_portable_node() {
  TARGET="$(detect_node_platform_target)"
  NODE_TMP="$TMP_DIR/node"
  NODE_ARCHIVE_FILE="$NODE_TMP/node.tar.gz"
  mkdir -p "$NODE_TMP" "$(dirname "$RUNTIME_NODE_DIR")"
  # Extract on the same filesystem as RUNTIME_NODE_DIR so mv is atomic and preserves bin/npm symlinks.
  NODE_EXTRACT_PARENT="$(dirname "$RUNTIME_NODE_DIR")/.node-extract.$$"
  rm -rf "$NODE_EXTRACT_PARENT"
  mkdir -p "$NODE_EXTRACT_PARENT"
  NODE_EXTRACT="$NODE_EXTRACT_PARENT"

  if [ -n "${XIAOXING_NODE_ARCHIVE:-}" ]; then
    log "Installing portable Node.js from offline archive $XIAOXING_NODE_ARCHIVE ..."
    fetch_url "$XIAOXING_NODE_ARCHIVE" "$NODE_ARCHIVE_FILE"
  else
    CHANNEL="$NODE_VERSION"
    case "$CHANNEL" in
      latest-*|v*) ;;
      *) CHANNEL="v$CHANNEL" ;;
    esac
    MIRROR_TRIMMED="${NODE_MIRROR%/}"
    SHASUMS_URL="$MIRROR_TRIMMED/$CHANNEL/SHASUMS256.txt"
    SHASUMS_FILE="$NODE_TMP/SHASUMS256.txt"
    log "Compatible Node.js (^24.22.3 || >=26.13.1) not found; resolving official portable Node.js ($TARGET) from $SHASUMS_URL ..."
    fetch_url "$SHASUMS_URL" "$SHASUMS_FILE"

    MATCH_LINE="$(tr -d '\r' < "$SHASUMS_FILE" | grep -E "[[:space:]]+node-v[0-9]+\\.[0-9]+\\.[0-9]+-${TARGET}\\.tar\\.gz\$" | head -n 1 || true)"
    [ -n "$MATCH_LINE" ] || fail "Could not find a ${TARGET}.tar.gz entry in $SHASUMS_URL"
    EXPECTED_SHA="$(printf '%s' "$MATCH_LINE" | awk '{print $1}')"
    NODE_FILENAME="$(printf '%s' "$MATCH_LINE" | awk '{print $2}')"
    NODE_DL_URL="$MIRROR_TRIMMED/$CHANNEL/$NODE_FILENAME"

    log "Downloading $NODE_FILENAME (isolated under $RUNTIME_NODE_DIR; no root required) ..."
    fetch_url "$NODE_DL_URL" "$NODE_ARCHIVE_FILE"

    ACTUAL_SHA="$(compute_sha256 "$NODE_ARCHIVE_FILE")"
    if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
      fail "SHA-256 mismatch for $NODE_FILENAME (expected $EXPECTED_SHA, got $ACTUAL_SHA)"
    fi
    log "Verified SHA-256 checksum for $NODE_FILENAME."
  fi

  tar -xzf "$NODE_ARCHIVE_FILE" -C "$NODE_EXTRACT" || fail "Failed to extract Node.js archive"

  SOURCE_NODE=""
  if [ -x "$NODE_EXTRACT/bin/node" ]; then
    SOURCE_NODE="$NODE_EXTRACT"
  else
    for cand in "$NODE_EXTRACT"/*; do
      if [ -x "$cand/bin/node" ]; then
        SOURCE_NODE="$cand"
        break
      fi
    done
  fi
  [ -n "$SOURCE_NODE" ] || fail "Extracted Node.js archive did not contain bin/node"

  mkdir -p "$(dirname "$RUNTIME_NODE_DIR")"
  NODE_STAGING="${RUNTIME_NODE_DIR}.new.$$"
  NODE_BACKUP="${RUNTIME_NODE_DIR}.old.$$"
  rm -rf "$NODE_STAGING" "$NODE_BACKUP"
  mv "$SOURCE_NODE" "$NODE_STAGING"

  NEW_VER="$("$NODE_STAGING/bin/node" -v 2>/dev/null || true)"
  [ -n "$NEW_VER" ] || fail "Downloaded portable Node.js failed to execute ($NODE_STAGING/bin/node)"

  if [ -d "$RUNTIME_NODE_DIR" ]; then
    mv "$RUNTIME_NODE_DIR" "$NODE_BACKUP"
  fi
  if ! mv "$NODE_STAGING" "$RUNTIME_NODE_DIR"; then
    if [ -d "$NODE_BACKUP" ]; then
      mv "$NODE_BACKUP" "$RUNTIME_NODE_DIR" || true
    fi
    fail "Failed to install portable Node.js into $RUNTIME_NODE_DIR"
  fi
  rm -rf "$NODE_BACKUP" "$NODE_EXTRACT_PARENT"
  NODE_EXTRACT_PARENT=""

  XIAOXING_NODE="$RUNTIME_NODE_DIR/bin/node"
  export XIAOXING_NODE
  PATH="$RUNTIME_NODE_DIR/bin:$PATH"
  export PATH
  log "Portable Node.js $NEW_VER installed to $RUNTIME_NODE_DIR"
}

ensure_node_runtime() {
  if [ -n "${XIAOXING_NODE:-}" ] && [ -x "$XIAOXING_NODE" ]; then
    PATH="$(dirname "$XIAOXING_NODE"):$PATH"
    export PATH
    return 0
  fi
  if [ -x "$RUNTIME_NODE_DIR/bin/node" ] && node_version_compatible "$RUNTIME_NODE_DIR/bin/node"; then
    XIAOXING_NODE="$RUNTIME_NODE_DIR/bin/node"
    export XIAOXING_NODE
    PATH="$RUNTIME_NODE_DIR/bin:$PATH"
    export PATH
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    SYS_NODE="$(command -v node)"
    if node_version_compatible "$SYS_NODE" && command -v npm >/dev/null 2>&1; then
      return 0
    fi
    SYS_VER="$("$SYS_NODE" -v 2>/dev/null || printf 'unknown')"
    if [ "$AUTO_NODE" = "0" ]; then
      log "WARNING: System Node.js ($SYS_VER) or npm does not meet DSH requirement (^24.22.3 || >=26.13.1; XIAOXING_AUTO_NODE=0)."
      return 0
    fi
    log "System Node.js ($SYS_VER) or npm is missing/older than DSH requirement (^24.22.3 || >=26.13.1); installing isolated portable Node.js 24..."
    install_portable_node
    return 0
  fi
  if [ "$AUTO_NODE" = "0" ]; then
    if [ -x "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" ]; then
      return 0
    fi
    fail "Node.js (>= 24.22.3) was not found and XIAOXING_AUTO_NODE=0. Install Node.js first (https://nodejs.org) or set XIAOXING_NODE=/path/to/node."
  fi
  install_portable_node
}

main() {
command -v tar >/dev/null 2>&1 || fail "tar is required to unpack the standalone CLI archive."

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/xiaoxing-install.XXXXXX")"
ensure_node_runtime
ARCHIVE_FILE="$TMP_DIR/gateway.tar.gz"
EXTRACT_DIR="$TMP_DIR/extracted"
mkdir -p "$EXTRACT_DIR"

log "Fetching standalone CLI from $ARCHIVE_URL ..."
fetch_url "$ARCHIVE_URL" "$ARCHIVE_FILE"

tar -xzf "$ARCHIVE_FILE" -C "$EXTRACT_DIR" || fail "Failed to extract archive $ARCHIVE_FILE"

SOURCE_DEPLOY=""
if [ -f "$EXTRACT_DIR/deploy/core/cli.mjs" ]; then
  SOURCE_DEPLOY="$EXTRACT_DIR/deploy"
else
  for candidate in "$EXTRACT_DIR"/*/deploy; do
    if [ -f "$candidate/core/cli.mjs" ]; then
      SOURCE_DEPLOY="$candidate"
      break
    fi
  done
fi

[ -n "$SOURCE_DEPLOY" ] || fail "Archive did not contain deploy/core/cli.mjs"
[ -f "$SOURCE_DEPLOY/xiaoxing.sh" ] || fail "Archive did not contain deploy/xiaoxing.sh"
chmod +x "$SOURCE_DEPLOY/xiaoxing.sh" "$SOURCE_DEPLOY/core/cli.mjs" "$SOURCE_DEPLOY/core/runner.mjs"

# S01: Preview mode (`--dry-run`) runs directly from temporary staging without writing
# CLI_DIR, ~/.local/bin/xiaoxing, or modifying shell rc files.
HAS_DRY_RUN=0
for arg in "$@"; do
  if [ "$arg" = "--dry-run" ]; then
    HAS_DRY_RUN=1
    break
  fi
done
if [ "$HAS_DRY_RUN" = "1" ]; then
  log "Running preview (--dry-run) from temporary staging without modifying $CLI_DIR or shell config..."
  set +e
  "$SOURCE_DEPLOY/xiaoxing.sh" "$@"
  DRY_RC=$?
  set -e
  cleanup
  exit "$DRY_RC"
fi

# S01: Interactive wizard runs from temporary staging first; only persist standalone CLI,
# symlink, and shell PATH after the user confirms actual installation (exit 10 = preview/cancel).
WIZARD_COMPLETED=0
if [ "$#" -eq 0 ] && [ "${XIAOXING_CLI_ONLY:-0}" != "1" ] && [ "${XIAOXING_NONINTERACTIVE:-0}" != "1" ] && [ "${CI:-}" != "true" ] && [ "${CI:-}" != "1" ]; then
  WIZ_TTY_MODE=""
  if [ -t 0 ] && [ -t 1 ]; then
    WIZ_TTY_MODE="stdio"
  elif [ -t 1 ] && ( : </dev/tty ) 2>/dev/null; then
    WIZ_TTY_MODE="devtty"
  fi
  if [ -n "$WIZ_TTY_MODE" ]; then
    log "Starting interactive installation wizard (staged preview before installing standalone CLI)..."
    set +e
    if [ "$WIZ_TTY_MODE" = "devtty" ]; then
      XIAOXING_INSTALLER_STAGED=1 "$SOURCE_DEPLOY/xiaoxing.sh" setup --interactive </dev/tty
    else
      XIAOXING_INSTALLER_STAGED=1 "$SOURCE_DEPLOY/xiaoxing.sh" setup --interactive
    fi
    WIZ_RC=$?
    set -e
    if [ "$WIZ_RC" -eq 10 ]; then
      cleanup
      exit 0
    fi
    if [ "$WIZ_RC" -ne 0 ]; then
      cleanup
      exit "$WIZ_RC"
    fi
    WIZARD_COMPLETED=1
  fi
fi

mkdir -p "$CLI_DIR"
TARGET_DEPLOY="$CLI_DIR/deploy"
BACKUP_DEPLOY="$CLI_DIR/deploy.old.$$"
STAGING_DEPLOY="$CLI_DIR/deploy.new.$$"

rm -rf "$STAGING_DEPLOY" "$BACKUP_DEPLOY"
cp -R "$SOURCE_DEPLOY" "$STAGING_DEPLOY"
chmod +x "$STAGING_DEPLOY/xiaoxing.sh" "$STAGING_DEPLOY/core/cli.mjs" "$STAGING_DEPLOY/core/runner.mjs"

if [ -d "$TARGET_DEPLOY" ]; then
  mv "$TARGET_DEPLOY" "$BACKUP_DEPLOY"
fi
if ! mv "$STAGING_DEPLOY" "$TARGET_DEPLOY"; then
  if [ -d "$BACKUP_DEPLOY" ]; then
    mv "$BACKUP_DEPLOY" "$TARGET_DEPLOY" || true
  fi
  fail "Failed to move standalone CLI into $TARGET_DEPLOY"
fi
rm -rf "$BACKUP_DEPLOY"

# Always create ~/.local/bin/xiaoxing convenience link when writable (needed on fresh Ubuntu & macOS where ~/.local/bin does not exist yet).
LOCAL_BIN="$HOME/.local/bin"
LINK_CREATED=0
if mkdir -p "$LOCAL_BIN" 2>/dev/null && [ -w "$LOCAL_BIN" ]; then
  if ln -sf "$TARGET_DEPLOY/xiaoxing.sh" "$LOCAL_BIN/xiaoxing" 2>/dev/null; then
    LINK_CREATED=1
  fi
fi

IN_PATH=0
case ":${PATH:-}:" in
  *":$LOCAL_BIN:"*) IN_PATH=1 ;;
esac

PATH_RC_UPDATED=""
if [ "$LINK_CREATED" = "1" ] && [ "$IN_PATH" = "0" ] && [ "${XIAOXING_NO_MODIFY_PATH:-0}" != "1" ]; then
  OS_NAME="$(uname -s 2>/dev/null || printf 'unknown')"
  SHELL_BASE="$(basename "${SHELL:-sh}")"
  RC_TARGET=""
  if [ "$OS_NAME" = "Darwin" ] || [ "$SHELL_BASE" = "zsh" ]; then
    RC_TARGET="$HOME/.zshrc"
  elif [ "$SHELL_BASE" = "bash" ] && [ -f "$HOME/.bashrc" ]; then
    RC_TARGET="$HOME/.bashrc"
  else
    RC_TARGET="$HOME/.profile"
  fi
  if [ -n "$RC_TARGET" ]; then
    if [ ! -f "$RC_TARGET" ] || ! grep -F '.local/bin' "$RC_TARGET" >/dev/null 2>&1; then
      if {
        printf '\n# Added by xiaoxing-gateway installer\n'
        printf 'export PATH="$HOME/.local/bin:$PATH"\n'
      } >> "$RC_TARGET" 2>/dev/null; then
        PATH_RC_UPDATED="$RC_TARGET"
      fi
    fi
  fi
fi

RUNNER="$TARGET_DEPLOY/xiaoxing.sh"
log "Standalone CLI installed to: $RUNNER"
if [ "$LINK_CREATED" = "1" ]; then
  log "CLI command linked at: $LOCAL_BIN/xiaoxing"
  if [ -n "$PATH_RC_UPDATED" ]; then
    log "Added ~/.local/bin to $PATH_RC_UPDATED for future shells (portable Node stays isolated)."
  fi
  if [ "$IN_PATH" = "0" ]; then
    log "Tip: run 'export PATH=\"\$HOME/.local/bin:\$PATH\"' in this shell (or open a new terminal) to use 'xiaoxing' directly."
  fi
fi
cleanup

if [ "$#" -gt 0 ]; then
  NEED_TTY=0
  for arg in "$@"; do
    if [ "$arg" = "--interactive" ] || [ "$arg" = "-i" ]; then
      NEED_TTY=1
      break
    fi
  done
  if [ "$NEED_TTY" = "1" ] && [ ! -t 0 ] && [ -t 1 ] && ( : </dev/tty ) 2>/dev/null; then
    exec "$RUNNER" "$@" </dev/tty
  fi
  exec "$RUNNER" "$@"
fi

DISPLAY_CMD="sh \"$RUNNER\""
if [ "$LINK_CREATED" = "1" ]; then
  if [ "$IN_PATH" = "1" ]; then
    DISPLAY_CMD="xiaoxing"
  else
    DISPLAY_CMD="$LOCAL_BIN/xiaoxing"
  fi
fi

if [ "$WIZARD_COMPLETED" = "1" ]; then
  exit 0
fi

if [ "${XIAOXING_CLI_ONLY:-0}" != "1" ]; then
  log "No interactive terminal detected (or non-interactive mode active); standalone CLI is installed."
fi

cat >&2 <<EOF

XiaoxingBot Gateway standalone CLI is ready!
Run one of the following commands to continue:

  # Launch the interactive installation wizard (choose DSH stable/dev, plugin suite & auto-update):
  $DISPLAY_CMD setup --interactive

  # Non-interactive setup (DSH Web stable + full Xiaoxing suite + start):
  $DISPLAY_CMD setup --mode web --channel stable --plugins full --start

  # Preview setup without modifying files or processes:
  $DISPLAY_CMD setup --mode web --channel stable --plugins full --dry-run

  # Discover existing DSH installations (read-only):
  $DISPLAY_CMD discover

  # Show all CLI commands:
  $DISPLAY_CMD --help
EOF
}

main "$@"
