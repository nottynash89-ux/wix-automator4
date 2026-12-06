#!/usr/bin/env bash
# start.sh — Wix Automator portable v5.4-slim (Linux)
# Slim build: uses the HOST's Node.js v22+ (ABI 127) instead of a bundled
# node-portable, so the archive is ~15 MB instead of ~56 MB. The linux-x64
# native modules (better-sqlite3, sharp) are bundled and load under any
# Node v22.x (ABI 127). Runs on any Linux with glibc >= 2.28 + Node v22 installed,
# including every z code sandbox (which ships Node v22.16.0).
set -u
cd "$(dirname "$0")"

# 0. Load .env — but NEVER override a var already set in the environment
#    (so Replit's injected $PORT, or any user export, wins over .env).
if [ -f .env ]; then
  set -a
  while IFS='=' read -r key val; do
    case "$key" in ''|'#'*) continue ;; esac
    if [ -z "${!key:-}" ]; then
      eval "export $key=\"\$val\""
    fi
  done < .env
  set +a
fi

# 1. Resolve Node.js v22 (ABI 127 — matches the shipped native modules).
#    Try: bundled node-portable (if present) -> system node -> z code sandbox node.
NODE_EXE=""
if [ -x "$PWD/node-portable/bin/node" ]; then
  NODE_EXE="$PWD/node-portable/bin/node"
elif [ -x /opt/zcode/rt/runtime/node ]; then
  NODE_EXE=/opt/zcode/rt/runtime/node
elif command -v node >/dev/null 2>&1; then
  NODE_EXE="$(command -v node)"
else
  echo "[ERROR] No Node.js found."
  echo "        This slim build needs Node.js v22+ on the host (ABI 127)."
  echo "        Install from https://nodejs.org/ or run on a z code sandbox (which has it)."
  exit 1
fi

# 2. Backend + database must be present.
if [ ! -f artifacts/api-server/dist/index.mjs ]; then
  echo "[ERROR] Backend (artifacts/api-server/dist/index.mjs) missing — zip incomplete."
  exit 1
fi
if [ ! -f db/custom.db ]; then
  echo "[ERROR] Database (db/custom.db) missing — zip incomplete."
  exit 1
fi

# 3. Resolve PORT (default 3000). Replit / z pane inject PORT via env; that wins.
: "${PORT:=3000}"

# 4. Database URL (forward slashes; file:// works on Linux).
export DATABASE_URL="file:$PWD/db/custom.db"
export NODE_ENV=production
# Bind all interfaces so Replit / z-pane side preview can proxy the port.
export HOSTNAME=0.0.0.0
export HOST=0.0.0.0

echo "============================================================"
echo "  Wix Automator - Portable v5.4-slim (Linux)"
echo "  Node: $NODE_EXE ($("$NODE_EXE" --version))"
echo "  Open: http://localhost:$PORT/   (bound 0.0.0.0:$PORT)"
echo "  This terminal shows server logs. Ctrl+C to stop."
echo "============================================================"
echo
echo "[run] Starting..."
echo

# Best-effort browser open on desktop Linux (no-op on headless / Replit / z pane).
( sleep 3
  if [ -n "${DISPLAY:-}" ] && command -v xdg-open >/dev/null 2>&1; then
    xdg-open "http://localhost:$PORT/" >/dev/null 2>&1 || true
  fi
) &

cd artifacts/api-server
exec "$NODE_EXE" --enable-source-maps dist/index.mjs
