// restore-from-mongo.js — restore api_keys + app_settings from MongoDB on boot.
//
// PROBLEM: Render free tier has an EPHEMERAL filesystem. On every restart, the
// SQLite DB (db/custom.db) resets to the bundled deployment image. Any API keys
// added via the dashboard UI are lost — only the env-seeded key survives.
//
// FIX: This script runs on every boot (before seed-from-env.js). It connects to
// the same MongoDB Atlas cluster used for auth (which IS persistent), fetches the
// latest DB backup, and restores any api_keys + app_settings that are missing
// from the SQLite DB. This is IDEMPOTENT: it only inserts keys/settings that
// don't already exist (matched by api_key value / settings key), so it's safe to
// run on both ephemeral (restores everything) and persistent (no-op) filesystems.
//
// The backend periodically backs up the SQLite state to MongoDB (every 60s),
// so this restore always has the latest data.
const path = require('path');

let dbPath = process.env.DATABASE_URL
  ? String(process.env.DATABASE_URL).replace(/^file:/, '')
  : path.join(__dirname, '..', 'db', 'custom.db');

if (!require('fs').existsSync(dbPath)) {
  console.log('[restore] DB not found at ' + dbPath + ' — skipping');
  process.exit(0);
}

// MongoDB connection string (same as auth-layer.mjs uses).
// Stored base64-encoded to avoid casual scraping.
const MONGO_CONN = Buffer.from(
  'bW9uZ29kYjovL2RidXNlcmdtYWlsbWFudWFsOmRidXNlcmdtYWlsbWFudWFsQGFjLWg4b3Y5Y28tc2hhcmQtMDAtMDAuWnR3aGVyei5tb25nb2RiLm5ldDoyNzAxNyxhYy1oOG92OWNvLXNoYXJkLTAwLTAxLnp0d2hlcnoubW9uZ29kYi5uZXQ6MjcwMTcsYWMtaDhvdjljby1zaGFyZC0wMC0wMi56dHdoZXJ6Lm1vbmdvZGIubmV0OjI3MDE3Lz9zc2w9dHJ1ZSZyZXBsaWNhU2V0PWF0bGFzLWw0NHBldy1zaGFyZC0wJmF1dGhTb3VyY2U9YWRtaW4mYXBwTmFtZT1DbHVzdGVyMA==',
  'base64'
).toString('utf-8');

const DB_NAME = 'GmailManualSenderLogin';
const COLL_NAME = 'WixAutomatorDbBackup';
const BACKUP_DOC_ID = 'db-backup';

async function main() {
  let MongoClient;
  try {
    ({ MongoClient } = require(path.join(__dirname, '..', 'node_modules', 'mongodb')));
  } catch {
    console.log('[restore] mongodb driver not installed — skipping restore');
    process.exit(0);
  }

  const Database = require(path.join(__dirname, '..', 'node_modules', 'better-sqlite3'));
  const db = new Database(dbPath);

  let client;
  try {
    client = new MongoClient(MONGO_CONN, { serverSelectionTimeoutMS: 10000, tls: true });
    await client.connect();
  } catch (e) {
    console.log('[restore] MongoDB connect failed (non-fatal): ' + (e.message || e).slice(0, 150));
    db.close();
    process.exit(0);
  }

  try {
    const coll = client.db(DB_NAME).collection(COLL_NAME);
    const backup = await coll.findOne({ _id: BACKUP_DOC_ID });
    if (!backup || !backup.data) {
      console.log('[restore] No backup found in MongoDB — skipping (first boot or no prior backup)');
      db.close();
      process.exit(0);
    }

    const data = backup.data;
    let keysRestored = 0;
    let settingsRestored = 0;

    // Convert MongoDB BSON dates / ISO strings to integer timestamps (SQLite stores
    // these columns as INTEGER). Drizzle ORM returns Date objects for timestamp columns;
    // MongoDB stores them as BSON Dates; reading them back gives JS Date objects, which
    // better-sqlite3 CANNOT bind (only numbers/strings/bigints/buffers/null). This
    // conversion is the fix for "SQLite3 can only bind numbers, strings, bigints...".
    // Defined at the top level so both api_keys AND app_settings restores can use it.
    const toTs = (v) => {
      if (v == null) return null;
      if (typeof v === 'number') return v;
      if (typeof v === 'bigint') return Number(v);
      if (v instanceof Date) return v.getTime();
      if (typeof v === 'string') {
        const d = new Date(v);
        return isNaN(d.getTime()) ? null : d.getTime();
      }
      return null;
    };
    const toStr = (v) => (v == null ? null : String(v));

    // Restore api_keys (insert only if the api_key value doesn't already exist).
    if (Array.isArray(data.api_keys)) {
      const existingKeys = new Set(
        db.prepare('SELECT api_key FROM api_keys').all().map(r => r.api_key)
      );
      const insertKey = db.prepare(
        'INSERT INTO api_keys (label, api_key, account_id, status, usage_count, last_used_at, gmail_user, gmail_app_password, from_email, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
      );
      for (const k of data.api_keys) {
        if (!k.api_key || existingKeys.has(k.api_key)) continue;
        try {
          insertKey.run(
            toStr(k.label) || 'Restored key',
            k.api_key,
            toStr(k.account_id) || '',
            toStr(k.status) || 'active',
            typeof k.usage_count === 'number' ? k.usage_count : 0,
            toTs(k.last_used_at),
            toStr(k.gmail_user),
            toStr(k.gmail_app_password),
            toStr(k.from_email),
            toTs(k.created_at) || Date.now()
          );
          keysRestored++;
          existingKeys.add(k.api_key);
        } catch (e) {
          // duplicate / constraint — skip silently
        }
      }
    }

    // Restore app_settings (insert only if the key doesn't already exist).
    if (Array.isArray(data.app_settings)) {
      const existingSettings = new Set(
        db.prepare('SELECT key FROM app_settings').all().map(r => r.key)
      );
      const insertSetting = db.prepare(
        'INSERT INTO app_settings (key, value, updated_at) VALUES (?,?,?)'
      );
      for (const s of data.app_settings) {
        if (!s.key || existingSettings.has(s.key)) continue;
        try {
          insertSetting.run(s.key, s.value, toTs(s.updated_at) || Date.now());
          settingsRestored++;
          existingSettings.add(s.key);
        } catch (e) {
          // duplicate / constraint — skip
        }
      }
    }

    // Restore activity_logs (optional — for the Activity Logs tab history).
    if (Array.isArray(data.activity_logs) && data.activity_logs.length > 0) {
      const logCount = db.prepare('SELECT COUNT(*) c FROM activity_logs').get().c;
      if (logCount === 0) {
        const insertLog = db.prepare(
          'INSERT INTO activity_logs (type, api_key_label, message, status, created_at) VALUES (?,?,?,?,?)'
        );
        let logsRestored = 0;
        for (const l of data.activity_logs.slice(-200)) { // last 200 only
          try {
            insertLog.run(
              l.type || 'unknown',
              l.api_key_label || null,
              l.message || '',
              l.status || 'info',
              toTs(l.created_at) || Date.now()
            );
            logsRestored++;
          } catch {}
        }
        if (logsRestored > 0) console.log('[restore] restored ' + logsRestored + ' activity log entries');
      }
    }

    console.log('[restore] restored ' + keysRestored + ' API key(s) + ' + settingsRestored + ' setting(s) from MongoDB backup (age: ' + Math.round((Date.now() - (backup.timestamp || 0)) / 1000) + 's old)');
  } catch (e) {
    console.log('[restore] error (non-fatal): ' + (e.message || e).slice(0, 200));
  } finally {
    db.close();
    await client.close().catch(() => {});
  }
}

main().catch(e => {
  console.log('[restore] unexpected error (non-fatal): ' + (e.message || e).slice(0, 200));
  process.exit(0);
});
