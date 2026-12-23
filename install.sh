#!/usr/bin/env sh
# XiaoxingBot Gateway V1 — Zero-Clone Remote Bootstrapper (Linux / macOS).
#
# Usage:
#   # 1. Install standalone CLI only (~/.dsh/xiaoxing/cli):
#   curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | sh
#
#   # 2. One-command from-scratch setup (install DSH Web + register + @xiaoxing/gateway + start):
#   curl -fsSL https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.sh | sh -s -- setup --mode web --start
#
# Environment overrides (mirrors / offline / custom install directory):
#   XIAOXING_CLI_DIR       Target directory for standalone deploy scripts (default: ${DSH_HOME:-$HOME/.dsh}/xiaoxing/cli)
#   XIAOXING_REPO          GitHub owner/repo (default: xiaoxing-nya/xiaoxing-gateway-dsh)
#   XIAOXING_REF           Branch or tag ref (default: main)
#   XIAOXING_ARCHIVE_URL   Direct .tar.gz URL or local file path (overrides GitHub download)
#   XIAOXING_NODE          Explicit Node.js binary path

set -eu

REPO="${XIAOXING_REPO:-xiaoxing-nya/xiaoxing-gateway-dsh}"
REF="${XIAOXING_REF:-main}"
DSH_HOME_RESOLVED="${DSH_HOME:-$HOME/.dsh}"
CLI_DIR="${XIAOXING_CLI_DIR:-$DSH_HOME_RESOLVED/xiaoxing/cli}"
ARCHIVE_URL="${XIAOXING_ARCHIVE_URL:-https://github.com/$REPO/archive/$REF.tar.gz}"

TMP_DIR=""
cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
  TMP_DIR=""
}
trap cleanup EXIT INT TERM

log() {
  printf '[xiaoxing-install] %s\n' "$*" >&2
}

fail() {
  printf '[xiaoxing-install] ERROR: %s\n' "$*" >&2
  exit 1
}

check_node_runtime() {
  if [ -n "${XIAOXING_NODE:-}" ] && [ -x "$XIAOXING_NODE" ]; then
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    NODE_VER="$(node -v 2>/dev/null || true)"
    case "$NODE_VER" in
      v24.*|v25.*|v26.*|v27.*|v28.*|v29.*|v3*)
        return 0
        ;;
      *)
        log "WARNING: Found Node.js $NODE_VER, but DSH requires ^24.22.3 || >=26.13.1."
        log "Please upgrade Node.js (https://nodejs.org or nvm) before running DSH."
        return 0
        ;;
    esac
  fi
  if [ -x "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" ]; then
    return 0
  fi
  fail "Node.js (>= 24.22.3) was not found. Install Node.js first (https://nodejs.org) or set XIAOXING_NODE=/path/to/node."
}

download_archive() {
  DEST="$1"
  case "$ARCHIVE_URL" in
    file://*)
      SRC_PATH="${ARCHIVE_URL#file://}"
      [ -f "$SRC_PATH" ] || fail "Local archive not found: $SRC_PATH"
      cp "$SRC_PATH" "$DEST"
      return 0
      ;;
  esac
  if [ -f "$ARCHIVE_URL" ]; then
    cp "$ARCHIVE_URL" "$DEST"
    return 0
  fi
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$ARCHIVE_URL" -o "$DEST" || fail "Failed to download $ARCHIVE_URL"
    return 0
  fi
  if command -v wget >/dev/null 2>&1; then
    wget -qO "$DEST" "$ARCHIVE_URL" || fail "Failed to download $ARCHIVE_URL"
    return 0
  fi
  fail "Neither curl nor wget is available to download $ARCHIVE_URL"
}

check_node_runtime
command -v tar >/dev/null 2>&1 || fail "tar is required to unpack the standalone CLI archive."

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/xiaoxing-install.XXXXXX")"
ARCHIVE_FILE="$TMP_DIR/gateway.tar.gz"
EXTRACT_DIR="$TMP_DIR/extracted"
mkdir -p "$EXTRACT_DIR"

log "Fetching standalone CLI from $ARCHIVE_URL ..."
download_archive "$ARCHIVE_FILE"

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

# Create optional ~/.local/bin/xiaoxing convenience link when directory exists and is writable.
if [ -d "$HOME/.local/bin" ] && [ -w "$HOME/.local/bin" ]; then
  ln -sf "$TARGET_DEPLOY/xiaoxing.sh" "$HOME/.local/bin/xiaoxing" 2>/dev/null || true
fi

RUNNER="$TARGET_DEPLOY/xiaoxing.sh"
log "Standalone CLI installed to: $RUNNER"
cleanup

if [ "$#" -gt 0 ]; then
  exec "$RUNNER" "$@"
fi

cat >&2 <<EOF

XiaoxingBot Gateway standalone CLI is ready!
Run one of the following commands to continue:

  # Preview a full from-scratch Web setup (no files/processes modified):
  sh "$RUNNER" setup --mode web --dry-run

  # Install DSH Web + register loopback instance + install @xiaoxing/gateway + start:
  sh "$RUNNER" setup --mode web --start

  # Discover existing DSH installations (read-only):
  sh "$RUNNER" discover

  # Show all CLI commands:
  sh "$RUNNER" --help
EOF
