// blast.js — Wix Invoices v4 blast engine
// Sends custom invoices to an email list (like the app's RSVP flow):
//   per recipient -> ensureContact -> create DRAFT invoice -> publish -> send (EMAIL_METHOD)
// Reuses the Wix Automator app's rotating proxies + Wix API key (read from the app's SQLite DB).
//
// Customization + randomization:
//   - amount: fixed, random-in-range, or per-recipient override
//   - description: single, or random-pick from a pool, with {name}/{email}/{amount}/{n} placeholders
//   - currency, issueDate (now or random offset), dueDate (issueDate + N days)
//   - reference number prefix
//   - concurrency (parallel workers), jitter (random delay between sends), retry with backoff
//
// Requires: undici (./node_modules/undici), better-sqlite3 (../node_modules/better-sqlite3 — the app's).

const { ProxyAgent, fetch } = require('undici');
const path = require('path');
const fs = require('fs');

// ---- Load the Wix key + proxies from the app's DB ----
function loadConfig(appDir) {
  const Database = require(path.join(appDir, 'node_modules', 'better-sqlite3'));
  const dbPath = path.join(appDir, 'db', 'custom.db');
  const db = new Database(dbPath, { readonly: true });
  try {
    const keyRow = db.prepare("SELECT api_key, account_id FROM api_keys WHERE status='active' ORDER BY id DESC LIMIT 1").get();
    const proxyRow = db.prepare("SELECT value FROM app_settings WHERE key='proxy-settings'").get();
    if (!keyRow) throw new Error('No active API key in the app DB. Add one in the Wix Automator dashboard first.');
    if (!proxyRow) throw new Error('No proxy-settings in the app DB.');
    return {
      apiKey: keyRow.api_key,
      accountId: keyRow.account_id,
      proxies: JSON.parse(proxyRow.value).proxies,
    };
  } finally {
    db.close();
  }
}

// ---- Browser fingerprint headers (mirrors the app's wixFetch) ----
const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
];
function buildHeaders(cfg, siteId) {
  return {
    Authorization: cfg.apiKey,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    'User-Agent': UA_POOL[Math.floor(Math.random() * UA_POOL.length)],
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'wix-site-id': siteId,
    'wix-account-id': cfg.accountId,
  };
}

// ---- Rotating proxy dispatcher ----
function makeWixFetch(cfg) {
  let idx = Math.floor(Math.random() * cfg.proxies.length);
  function nextProxy() { idx = (idx + 1) % cfg.proxies.length; return cfg.proxies[idx]; }
  function buildProxyUri(p) {
    const a = p.username && p.password ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@` : '';
    return `http://${a}${p.host}:${p.port}`;
  }
  async function wixFetch(method, urlPath, body, siteId, { retries = 4 } = {}) {
    const url = 'https://www.wixapis.com' + urlPath;
    const payload = body !== undefined && body !== null ? JSON.stringify(body) : undefined;
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const p = nextProxy();
      const dispatcher = new ProxyAgent({ uri: buildProxyUri(p), requestTls: { rejectUnauthorized: false } });
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 30000);
      try {
        const resp = await fetch(url, {
          method,
          headers: buildHeaders(cfg, siteId),
          body: payload,
          dispatcher,
          signal: ctrl.signal,
        });
        clearTimeout(to);
        const raw = await resp.text();
        if (resp.status === 429) {
          const ra = parseInt(resp.headers.get('retry-after') || '2', 10);
          const wait = (isNaN(ra) ? 2 : ra) * 1000 + Math.floor(Math.random() * 1000);
          await new Promise(r => setTimeout(r, wait));
          continue;
        }
        let data; try { data = JSON.parse(raw); } catch { data = raw; }
        return { status: resp.status, body: raw, data, ok: resp.status >= 200 && resp.status < 300 };
      } catch (e) {
        clearTimeout(to);
        lastErr = e;
      }
    }
    return { status: 0, body: String(lastErr), data: null, ok: false };
  }
  return wixFetch;
}

function parseWixError(r) {
  if (!r || !r.data) return '';
  const d = r.data;
  if (d.message) return d.message;
  if (d.details && d.details.applicationError) return d.details.applicationError.description || d.details.applicationError.code;
  if (d.details && d.details.validationError && d.details.validationError.fieldViolations) {
    return d.details.validationError.fieldViolations.map(v => `${v.field}: ${v.description}`).join(' | ');
  }
  return JSON.stringify(d).slice(0, 200);
}

// ---- Sites ----
async function listSites(wixFetch, siteId) {
  const r = await wixFetch('POST', '/site-list/v2/sites/query', { query: {} }, siteId);
  if (!r.ok) throw new Error('listSites: ' + parseWixError(r));
  const sites = (r.data && r.data.sites) || [];
  return sites.map(s => ({ siteId: s.id || s.siteId, displayName: s.displayName || s.name || '(unnamed)' }));
}

// ---- Contact: find or create ----
async function ensureContact(wixFetch, siteId, email, firstName, lastName) {
  const q = await wixFetch('POST', '/contacts/v4/contacts/query',
    { query: { filter: { 'info.emails.email': { $eq: email } } } }, siteId);
  if (q.ok && q.data && q.data.contacts && q.data.contacts.length) {
    return { id: q.data.contacts[0].id, created: false };
  }
  const c = await wixFetch('POST', '/contacts/v4/contacts', {
    info: {
      name: { first: firstName || 'Customer', last: lastName || '' },
      emails: { items: [{ email, primary: true }] },
    },
    allowDuplicates: false,
  }, siteId);
  if (c.ok && c.data && c.data.contact && c.data.contact.id) {
    return { id: c.data.contact.id, created: true };
  }
  throw new Error('ensureContact failed for ' + email + ': ' + parseWixError(c));
}

// ---- Invoice: create DRAFT -> publish -> send ----
async function createInvoice(wixFetch, siteId, contactId, opts) {
  const issueMs = opts.issueMs || Date.now();
  const issueDate = new Date(issueMs).toISOString();
  const dueMs = opts.dueMs || (issueMs + (opts.dueDays != null ? opts.dueDays : 30) * 86400000);
  const dueDate = new Date(dueMs).toISOString();
  const body = {
    invoice: {
      status: 'DRAFT',
      currency: opts.currency || 'USD',
      reference: {
        referenceType: 'STANDALONE',
        standaloneReference: { number: (opts.refPrefix || 'INV-') + Date.now().toString().slice(-6) + Math.floor(Math.random()*900+100) },
      },
      issueDate,
      dueDate,
      customerInfo: { contactId },
      lineItems: [{
        lineItemType: 'CUSTOM',
        customItem: { name: opts.description, quantity: '1', price: String(opts.amount) },
      }],
    },
  };
  const r = await wixFetch('POST', '/invoices/v4/invoices', body, siteId);
  if (!r.ok) throw new Error('createInvoice: ' + parseWixError(r));
  const inv = (r.data && r.data.invoice) || r.data;
  if (!inv || !inv.id) throw new Error('createInvoice: no id returned: ' + r.body.slice(0, 200));
  return inv.id;
}

async function publishInvoice(wixFetch, siteId, invoiceId) {
  const r = await wixFetch('POST', '/invoices/v4/invoices/' + invoiceId + '/publish', {}, siteId);
  // 428 "already published" is benign
  if (!r.ok && !/not applicable for action: PUBLISH/i.test(parseWixError(r))) {
    throw new Error('publishInvoice: ' + parseWixError(r));
  }
  return true;
}

async function sendInvoice(wixFetch, siteId, invoiceId, contactId) {
  const r = await wixFetch('POST', '/invoices/v4/invoices/' + invoiceId + '/send',
    { invoiceId, recipients: [{ contactId, sendMethods: ['EMAIL_METHOD'] }] }, siteId);
  if (!r.ok) throw new Error('sendInvoice: ' + parseWixError(r));
  const inv = (r.data && r.data.invoice) || r.data || {};
  const sent = Array.isArray(inv.statusQualifiers) && inv.statusQualifiers.includes('SENT');
  return { sent, statusQualifiers: inv.statusQualifiers || [] };
}

// ---- Helpers for randomization ----
function randFloat(min, max) { return Math.random() * (max - min) + min; }
function randAmount(min, max) { return parseFloat(randFloat(min, max).toFixed(2)); }
function pickRandom(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function fillTemplate(tpl, ctx) {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => (ctx[k] != null ? String(ctx[k]) : ''));
}
function jitter(ms) { if (ms > 0) return new Promise(r => setTimeout(r, ms + Math.floor(Math.random() * ms))); }

// Parse one recipient line: "email" | "name,email" | "name,email,amount" | "name,email,amount,description"
function parseRecipientLine(raw, n) {
  const line = raw.trim();
  if (!line || line.startsWith('#')) return null;
  const parts = line.split(',').map(s => s.trim());
  let email, firstName, lastName, amount, description;
  // find the email field (contains @)
  const emailIdx = parts.findIndex(p => p.includes('@'));
  if (emailIdx < 0) return { invalid: true, raw: line, reason: 'no email' };
  email = parts[emailIdx];
  // name could be before or after email
  const namePart = parts.find((p, i) => i !== emailIdx && p && !p.includes('@') && !/^\d+(\.\d+)?$/.test(p));
  if (namePart) {
    const nm = namePart.split(/\s+/);
    firstName = nm[0]; lastName = nm.slice(1).join(' ');
  } else {
    firstName = 'Customer'; lastName = String(n + 1);
  }
  const amountPart = parts.find((p, i) => i !== emailIdx && /^\d+(\.\d+)?$/.test(p));
  if (amountPart) amount = parseFloat(amountPart);
  // description: any remaining quoted or long field after amount
  const descIdx = parts.findIndex((p, i) => i > emailIdx && p && p !== namePart && p !== amountPart && p.length > 0 && !/^\d+(\.\d+)?$/.test(p) && !p.includes('@'));
  if (descIdx >= 0) description = parts[descIdx];
  return { email, firstName, lastName, amount, description };
}

// ---- The blast runner ----
// recipients: array of {email, firstName, lastName, amount?, description?} (parsed lines)
// options: { siteId, currency, amount, amountMin, amountMax, description, descriptions[], dueDays,
//            refPrefix, concurrency, jitterMs, retryCount, randomizeIssueDays }
// onProgress(result): called per recipient as they finish.
// Returns a summary.
async function runBlast(cfg, recipients, options, onProgress) {
  const wixFetch = makeWixFetch(cfg);
  const siteId = options.siteId;
  const descPool = options.descriptions && options.descriptions.length ? options.descriptions : (options.description ? [options.description] : ['Invoice']);
  let seq = 0;
  const total = recipients.length;

  // worker
  async function worker() {
    while (true) {
      const n = seq++;
      if (n >= total) return;
      const r = recipients[n];
      const startedAt = Date.now();
      let result = { n, email: r.email, name: (r.firstName + ' ' + r.lastName).trim(), startedAt };
      try {
        // determine amount
        let amount = r.amount;
        if (amount == null) {
          if (options.amountMin != null && options.amountMax != null) amount = randAmount(options.amountMin, options.amountMax);
          else amount = options.amount;
        }
        if (amount == null) throw new Error('no amount (set a fixed amount or min/max range, or a per-line amount)');
        // determine description
        let desc = r.description || pickRandom(descPool);
        desc = fillTemplate(desc, { name: r.firstName, email: r.email, amount, n: n + 1 });
        // issue date (optional random offset in days)
        let issueMs = Date.now();
        if (options.randomizeIssueDays) issueMs -= Math.floor(Math.random() * options.randomizeIssueDays) * 86400000;
        // contact
        const contact = await ensureContact(wixFetch, siteId, r.email, r.firstName, r.lastName);
        // create + publish + send (with retry)
        let lastErr;
        for (let attempt = 1; attempt <= (options.retryCount || 2) + 1; attempt++) {
          try {
            const invId = await createInvoice(wixFetch, siteId, contact.id, {
              amount, description: desc, currency: options.currency || 'USD',
              issueMs, dueDays: options.dueDays != null ? options.dueDays : 30,
              refPrefix: options.refPrefix || 'INV-',
            });
            await publishInvoice(wixFetch, siteId, invId);
            const send = await sendInvoice(wixFetch, siteId, invId, contact.id);
            result.ok = true;
            result.invoiceId = invId;
            result.amount = amount;
            result.description = desc;
            result.contactId = contact.id;
            result.contactCreated = contact.created;
            result.sent = send.sent;
            result.statusQualifiers = send.statusQualifiers;
            result.attempts = attempt;
            break;
          } catch (e) {
            lastErr = e;
            if (attempt <= (options.retryCount || 2)) {
              await new Promise(res => setTimeout(res, 1500 * attempt + Math.floor(Math.random() * 1000)));
            }
          }
        }
        if (!result.ok) throw lastErr;
      } catch (e) {
        result.ok = false;
        result.error = e.message;
      }
      result.ms = Date.now() - startedAt;
      if (onProgress) try { onProgress(result); } catch {}
      if (options.jitterMs > 0) await jitter(options.jitterMs);
    }
  }

  const workers = [];
  const concurrency = Math.max(1, Math.min(options.concurrency || 3, 10));
  for (let i = 0; i < concurrency; i++) workers.push(worker());
  await Promise.all(workers);

  return { total };
}

module.exports = { loadConfig, listSites, runBlast, parseRecipientLine, ensureContact, createInvoice, publishInvoice, sendInvoice };
