#!/bin/sh
# Read-only entry point: use DSH's Electron-backed Node when available, else Node on PATH.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -n "${DSH_NODE_EXECUTABLE:-}" ]; then
  ELECTRON_RUN_AS_NODE=1 exec "$DSH_NODE_EXECUTABLE" "$here/compaction-count.mjs" "$@"
fi
exec node "$here/compaction-count.mjs" "$@"

