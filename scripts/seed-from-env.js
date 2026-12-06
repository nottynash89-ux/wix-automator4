// seed-from-env.js — seed the Wix API key + proxies into the SQLite DB from env vars.
// Idempotent: only inserts if missing. Lets the app boot pre-configured on ephemeral
// filesystems (Render free tier) where the DB resets to the bundled seed on each deploy.
//
// Env vars:
//   WIX_API_KEY     — the Wix app IST. JWT
//   WIX_ACCOUNT_ID  — the Wix account id
//   WIX_KEY_LABEL   — optional label for the key (default "Wix API key (env)")
//   PROXY_LIST      — JSON array of {host,port,username,password} OR newline-separated
//                     "user:pass@host:port" / "host:port:user:pass" / "host:port" lines
//   DATABASE_URL    — set by start-render.sh (file:<path>); defaults to ../db/custom.db
const path = require('path');
const fs = require('fs');

let dbPath = process.env.DATABASE_URL
  ? String(process.env.DATABASE_URL).replace(/^file:/, '')
  : path.join(__dirname, '..', 'db', 'custom.db');

if (!fs.existsSync(dbPath)) {
  console.error('[seed] DB not found at ' + dbPath + ' — skipping seed');
  process.exit(0);
}

const Database = require(path.join(__dirname, '..', 'node_modules', 'better-sqlite3'));
const db = new Database(dbPath);

// 1. Seed Wix API key
if (process.env.WIX_API_KEY && process.env.WIX_ACCOUNT_ID) {
  const has = db.prepare("SELECT COUNT(*) c FROM api_keys WHERE status='active'").get().c;
  if (has === 0) {
    db.prepare(
      "INSERT INTO api_keys (label, api_key, account_id, status, usage_count, last_used_at, gmail_user, gmail_app_password, from_email, created_at) VALUES (?,?,?,?,0,NULL,NULL,NULL,NULL,?)"
    ).run(
      process.env.WIX_KEY_LABEL || 'Wix API key (env)',
      process.env.WIX_API_KEY,
      process.env.WIX_ACCOUNT_ID,
      'active',
      Date.now()
    );
    console.log('[seed] inserted Wix API key from env (account ' + String(process.env.WIX_ACCOUNT_ID).slice(0, 8) + '...)');
  } else {
    console.log('[seed] active API key already present (' + has + ') — skip');
  }
} else {
  console.log('[seed] WIX_API_KEY/WIX_ACCOUNT_ID env not set — skip key');
}

// 2. Seed proxies
if (process.env.PROXY_LIST) {
  const has = db.prepare("SELECT COUNT(*) c FROM app_settings WHERE key='proxy-settings'").get().c;
  if (has === 0) {
    const raw = String(process.env.PROXY_LIST).trim();
    let proxies;
    try {
      proxies = JSON.parse(raw); // JSON array
    } catch {
      proxies = raw.split(/\n+/).map(l => l.trim()).filter(Boolean).map(line => {
        let m = line.match(/^([^:@]+):([^@]+)@([^:]+):(\d+)$/); // user:pass@host:port
        if (m) return { username: m[1], password: m[2], host: m[3], port: Number(m[4]) };
        m = line.match(/^([^:]+):(\d+):([^:]*):(.*)$/); // host:port:user:pass
        if (m) return { host: m[1], port: Number(m[2]), username: m[3], password: m[4] };
        m = line.match(/^([^:]+):(\d+)$/); // host:port
        if (m) return { host: m[1], port: Number(m[2]) };
        return null;
      }).filter(Boolean);
    }
    if (Array.isArray(proxies) && proxies.length) {
      db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('proxy-settings', ?, ?)")
        .run(JSON.stringify({ proxies, rotationMode: 'per-request', enabled: true }), Date.now());
      console.log('[seed] inserted ' + proxies.length + ' proxies from env');
    } else {
      console.log('[seed] PROXY_LIST parsed to 0 proxies — skip');
    }
  } else {
    console.log('[seed] proxy-settings already present — skip');
  }
} else {
  console.log('[seed] PROXY_LIST env not set — skip proxies (Wix calls will go direct)');
}

db.close();
console.log('[seed] done');
