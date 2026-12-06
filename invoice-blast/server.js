// server.js — companion HTTP server for the Wix Invoice Blast tool.
// Node built-in http (no Express). Serves the UI + a small JSON/SSE API.
// Reads the Wix key + proxies from the Wix Automator app's SQLite DB.
//
// Endpoints:
//   GET  /                       -> UI (ui.html)
//   GET  /api/sites              -> [{siteId, displayName}]
//   POST /api/parse-recipients   -> {recipients:[...], errors:[...]}  (parse the textarea)
//   POST /api/blast              -> {blastId}  (starts a blast; body: {siteId, recipients, options})
//   GET  /api/blast/stream?id=   -> SSE stream: per-recipient result events, then a final summary.
//
// Env: APP_DIR (default: parent dir = the wix-automator app), BLAST_PORT (default 3001).

const http = require('http');
const fs = require('fs');
const path = require('path');
const { loadConfig, listSites, runBlast, parseRecipientLine } = require('./blast');

const APP_DIR = process.env.APP_DIR || path.resolve(__dirname, '..');
const PORT = parseInt(process.env.BLAST_PORT || '3001', 10);
const UI_PATH = path.join(__dirname, 'ui.html');

let cfg = null;
function ensureCfg() {
  cfg = loadConfig(APP_DIR);
  return cfg;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 2_000_000) reject(new Error('body too large')); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// In-memory blast state (single concurrent blast; the UI disables Run while one is active).
let currentBlast = null; // { id, clients: Set<res>, results: [], done: false, summary }

function sseWrite(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // UI
  if (url.pathname === '/' && req.method === 'GET') {
    try {
      const html = fs.readFileSync(UI_PATH);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (e) { return sendJson(res, 500, { error: 'ui.html missing: ' + e.message }); }
    return;
  }

  // sites
  if (url.pathname === '/api/sites' && req.method === 'GET') {
    try {
      const c = ensureCfg();
      const { makeWixFetchSites } = require('./blast');
      // use a temp wixFetch just for listing; siteId not needed for the query itself but header requires one.
      // Use the first site's id after a probe: we query without a real siteId by passing '' — Wix site-list works account-wide.
      const sites = await listSitesAccountWide(c);
      return sendJson(res, 200, { sites });
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  // parse recipients (dry-run)
  if (url.pathname === '/api/parse-recipients' && req.method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const lines = String(body.text || '').split(/\r?\n/);
      const recipients = []; const errors = [];
      lines.forEach((ln, i) => {
        const r = parseRecipientLine(ln, i);
        if (r === null) return;
        if (r.invalid) errors.push({ line: i + 1, raw: r.raw, reason: r.reason });
        else recipients.push(r);
      });
      return sendJson(res, 200, { recipients, errors, count: recipients.length });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }

  // start blast
  if (url.pathname === '/api/blast' && req.method === 'POST') {
    try {
      if (currentBlast && !currentBlast.done) return sendJson(res, 409, { error: 'A blast is already running. Wait for it to finish.' });
      const body = JSON.parse(await readBody(req) || '{}');
      const c = ensureCfg();
      const recipients = body.recipients || [];
      const options = body.options || {};
      if (!recipients.length) return sendJson(res, 400, { error: 'No recipients.' });
      if (!options.siteId) return sendJson(res, 400, { error: 'No siteId selected.' });

      const id = 'blast-' + Date.now();
      currentBlast = { id, clients: new Set(), results: [], done: false, summary: null, startedAt: Date.now() };
      // run async
      (async () => {
        try {
          const summary = await runBlast(c, recipients, options, (result) => {
            currentBlast.results.push(result);
            for (const client of currentBlast.clients) {
              try { sseWrite(client, 'result', result); } catch {}
            }
          });
          currentBlast.summary = summary; currentBlast.done = true;
          for (const client of currentBlast.clients) {
            try { sseWrite(client, 'done', { summary, total: summary.total }); } catch {}
          }
        } catch (e) {
          currentBlast.done = true; currentBlast.error = e.message;
          for (const client of currentBlast.clients) {
            try { sseWrite(client, 'error', { error: e.message }); } catch {}
          }
        }
      })();
      return sendJson(res, 200, { blastId: id });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }

  // SSE stream
  if (url.pathname === '/api/blast/stream' && req.method === 'GET') {
    if (!currentBlast) return sendJson(res, 404, { error: 'No blast running.' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    currentBlast.clients.add(res);
    // replay already-collected results
    for (const r of currentBlast.results) sseWrite(res, 'result', r);
    if (currentBlast.done) {
      if (currentBlast.error) sseWrite(res, 'error', { error: currentBlast.error });
      else sseWrite(res, 'done', { summary: currentBlast.summary, total: currentBlast.summary && currentBlast.summary.total });
    }
    req.on('close', () => { currentBlast.clients.delete(res); });
    return;
  }

  // current status (for the UI to check if a blast is active)
  if (url.pathname === '/api/blast/status' && req.method === 'GET') {
    if (!currentBlast) return sendJson(res, 200, { running: false });
    return sendJson(res, 200, {
      running: !currentBlast.done,
      done: currentBlast.done,
      results: currentBlast.results.length,
      total: currentBlast.summary && currentBlast.summary.total,
      error: currentBlast.error,
    });
  }

  sendJson(res, 404, { error: 'Not found: ' + url.pathname });
});

// list sites account-wide (no siteId needed for site-list/v2/sites/query)
async function listSitesAccountWide(c) {
  const { ProxyAgent, fetch } = require('undici');
  let idx = Math.floor(Math.random() * c.proxies.length);
  const p = c.proxies[(idx + 1) % c.proxies.length];
  const a = p.username && p.password ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@` : '';
  const dispatcher = new ProxyAgent({ uri: `http://${a}${p.host}:${p.port}`, requestTls: { rejectUnauthorized: false } });
  const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 30000);
  try {
    const resp = await fetch('https://www.wixapis.com/site-list/v2/sites/query', {
      method: 'POST',
      headers: {
        Authorization: c.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'wix-account-id': c.accountId,
      },
      body: JSON.stringify({ query: {} }),
      dispatcher, signal: ctrl.signal,
    });
    clearTimeout(to);
    const data = await resp.json().catch(() => ({}));
    const sites = data.sites || [];
    return sites.map(s => ({ siteId: s.id || s.siteId, displayName: s.displayName || s.name || '(unnamed)' }));
  } finally { clearTimeout(to); }
}

server.listen(PORT, '0.0.0.0', () => {
  try { ensureCfg(); } catch (e) { console.error('[blast] Could not load config from app DB:', e.message); }
  console.log(`[invoice-blast] listening on http://localhost:${PORT}/  (app dir: ${APP_DIR})`);
});
