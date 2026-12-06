// seed-proxies.js — upsert the rotating proxies into app_settings('proxy-settings').
// Usage: node scripts/seed-proxies.js db/custom.db
// Idempotent (delete-then-insert). Edit the RAW list below to change proxies.
// Format matches the api-server buildProxyUrl: {host,port,username,password} -> http://user:pass@host:port
const path = require('path');
const fs = require('fs');
const dbPath = process.argv[2] || path.join(__dirname, '..', 'db', 'custom.db');
if (!fs.existsSync(dbPath)) { console.error('DB not found:', dbPath); process.exit(1); }
const Database = require(path.join(__dirname, '..', 'node_modules', 'better-sqlite3'));

const RAW = `
45.38.107.97,6014,atknhopw,elf0javswjn6
64.137.96.74,6641,atknhopw,elf0javswjn6
198.23.243.226,6361,atknhopw,elf0javswjn6
38.154.185.97,6370,atknhopw,elf0javswjn6
191.96.254.138,6185,atknhopw,elf0javswjn6
198.46.161.42,5092,atknhopw,elf0javswjn6
64.137.10.153,5803,atknhopw,elf0javswjn6
104.164.49.38,7693,atknhopw,elf0javswjn6
23.26.71.145,5628,atknhopw,elf0javswjn6
104.239.107.47,5699,atknhopw,elf0javswjn6
`;
const proxies = RAW.trim().split(/\n+/).map(l => l.trim()).filter(Boolean).map(line => {
  const [host, port, username, password] = line.split(',').map(s => s.trim());
  return { host, port: Number(port), username, password };
});
const value = JSON.stringify({ proxies, rotationMode: 'per-request', enabled: true });
const db = new Database(dbPath);
db.prepare("DELETE FROM app_settings WHERE key='proxy-settings'").run();
db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('proxy-settings', ?, ?)").run(value, Date.now());
const row = db.prepare("SELECT value FROM app_settings WHERE key='proxy-settings'").get();
db.close();
const parsed = JSON.parse(row.value);
console.log(`[seed-proxies] ${dbPath}: ${parsed.proxies.length} proxies, rotation=${parsed.rotationMode}, enabled=${parsed.enabled}`);
