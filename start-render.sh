#!/usr/bin/env bash
# start-render.sh — Render-friendly launcher for Wix Automator v5.5.
# Differences vs start.sh:
#   - uses the Render-provided Node (no /opt/zcode path)
#   - honors $PORT (Render injects it)
#   - uses a persistent Disk for the SQLite DB if RENDER_DISK_PATH is set (paid plan),
#     otherwise the bundled db/custom.db (free tier — re-seeded from env on each boot)
#   - runs scripts/seed-from-env.js to populate the Wix API key + proxies from env vars
set -u
cd "$(dirname "$0")"

# 1. Node (Render provides v22 via .nvmrc / engines)
NODE_EXE=""
if command -v node >/dev/null 2>&1; then
  NODE_EXE="$(command -v node)"
elif [ -x "$PWD/node-portable/bin/node" ]; then
  NODE_EXE="$PWD/node-portable/bin/node"
else
  echo "[ERROR] No Node.js found. Set NODE_VERSION=22 in Render env, or add .nvmrc." >&2
  exit 1
fi

# 2. PORT (Render injects PORT; default 3000 for local). Export so the node process sees it.
export PORT="${PORT:-3000}"

# 3. Database: persistent Disk (paid) vs bundled (free, ephemeral)
if [ -n "${RENDER_DISK_PATH:-}" ] && [ -d "${RENDER_DISK_PATH:-}" ]; then
  mkdir -p "$RENDER_DISK_PATH/db"
  if [ ! -f "$RENDER_DISK_PATH/db/custom.db" ]; then
    cp db/custom.db "$RENDER_DISK_PATH/db/custom.db"
    echo "[start] seeded persistent DB from bundled db/custom.db"
  fi
  export DATABASE_URL="file:$RENDER_DISK_PATH/db/custom.db"
else
  export DATABASE_URL="file:$PWD/db/custom.db"
fi

export NODE_ENV=production HOSTNAME=0.0.0.0 HOST=0.0.0.0

echo "============================================================"
echo "  Wix Automator v5.5 (Render) — Node $("$NODE_EXE" --version)"
echo "  DB: $DATABASE_URL"
echo "  Port: $PORT (bound 0.0.0.0)"
echo "============================================================"

# 4. Restore DB from MongoDB (api_keys + app_settings + activity_logs).
#    Render free tier has an EPHEMERAL filesystem — on every restart, the SQLite
#    DB resets to the bundled image and all manually-added keys are lost. This
#    restore fetches the latest backup from MongoDB Atlas (which IS persistent)
#    and re-inserts any missing keys/settings. Idempotent — only inserts what's
#    missing. MUST run before seed-from-env.js so the env key doesn't shadow
#    restored keys.
"$NODE_EXE" scripts/restore-from-mongo.js || echo "[start] restore-from-mongo warned (non-fatal)"

# 5. Seed config from env (WIX_API_KEY, WIX_ACCOUNT_ID, PROXY_LIST) if missing.
#    Idempotent — only inserts if no active keys exist.
"$NODE_EXE" scripts/seed-from-env.js || echo "[start] seed-from-env warned (non-fatal)"

# 6. Launch the API server (serves dashboard + API on $PORT)
cd artifacts/api-server
exec "$NODE_EXE" --enable-source-maps dist/index.mjs
