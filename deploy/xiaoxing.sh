#!/usr/bin/env sh
# XiaoxingBot Gateway V1 — Linux / macOS Standalone Shell Bootstrapper.
# Runs on-demand without any resident daemon or IPC service. Works even when
# DeepSeek Harness is not installed, cannot boot, or @xiaoxing/gateway is absent.

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
CLI_ENTRY="$SCRIPT_DIR/core/cli.mjs"

if [ ! -f "$CLI_ENTRY" ]; then
  printf '[xiaoxing] Missing shared core entry: %s\n' "$CLI_ENTRY" >&2
  exit 2
fi

if [ -n "${XIAOXING_NODE:-}" ] && [ -x "$XIAOXING_NODE" ]; then
  exec "$XIAOXING_NODE" "$CLI_ENTRY" "$@"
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
