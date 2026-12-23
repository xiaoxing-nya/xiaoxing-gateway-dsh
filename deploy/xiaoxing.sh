#!/usr/bin/env sh
# XiaoxingBot Gateway V1 — Linux / macOS Standalone Shell Bootstrapper.
# Runs on-demand without any resident daemon or IPC service. Works even when
# DeepSeek Harness is not installed, cannot boot, or @xiaoxing/gateway is absent.

set -eu

SCRIPT_PATH="$0"
while [ -L "$SCRIPT_PATH" ]; do
  LINK_DIR=$(CDPATH= cd -- "$(dirname -- "$SCRIPT_PATH")" && pwd)
  LINK_TARGET=$(readlink "$SCRIPT_PATH")
  case "$LINK_TARGET" in
    /*) SCRIPT_PATH="$LINK_TARGET" ;;
    *) SCRIPT_PATH="$LINK_DIR/$LINK_TARGET" ;;
  esac
done
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$SCRIPT_PATH")" && pwd)
CLI_ENTRY="$SCRIPT_DIR/core/cli.mjs"
DSH_HOME_RESOLVED="${DSH_HOME:-$HOME/.dsh}"
MANAGED_NODE_BIN="$DSH_HOME_RESOLVED/xiaoxing/runtime/node/bin"

if [ ! -f "$CLI_ENTRY" ]; then
  printf '[xiaoxing] Missing shared core entry: %s\n' "$CLI_ENTRY" >&2
  exit 2
fi

if [ -n "${XIAOXING_NODE:-}" ] && [ -x "$XIAOXING_NODE" ]; then
  PATH="$(dirname "$XIAOXING_NODE"):${PATH:-}"
  export PATH
  exec "$XIAOXING_NODE" "$CLI_ENTRY" "$@"
fi

if [ -x "$MANAGED_NODE_BIN/node" ]; then
  PATH="$MANAGED_NODE_BIN:${PATH:-}"
  export PATH
  exec "$MANAGED_NODE_BIN/node" "$CLI_ENTRY" "$@"
fi

if command -v node >/dev/null 2>&1; then
  exec "$(command -v node)" "$CLI_ENTRY" "$@"
fi

if [ -x "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" ]; then
  ELECTRON_RUN_AS_NODE=1 exec "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" "$CLI_ENTRY" "$@"
fi

printf '[xiaoxing] Node.js runtime not found.\n' >&2
printf '  - Install Node.js >= 24.22.3 (https://nodejs.org), or\n' >&2
printf '  - Set XIAOXING_NODE=/path/to/node (offline runtime).\n' >&2
exit 127
