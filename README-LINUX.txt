Wix Automator — Linux Portable v5.5-slim (Invoices v4 + Bulk Blast)
==================================================================

v5.5 = v5.4 + the Invoice tab now actually sends invoices that email, plus a
new bulk "Invoice Blast" tool. See "WHAT'S NEW (v5.5)" below.


Slim build: uses the HOST's Node.js v22+ (ABI 127) instead of a bundled
node-portable. The linux-x64 native modules (better-sqlite3, sharp) are
included and load under any Node v22.x. Result: ~18 MB instead of ~56 MB.

REQUIREMENTS
------------
- Linux x64 with glibc >= 2.28
- Node.js v22.x installed on the host (ABI 127)
  * z code sandboxes ship Node v22.16.0 — already satisfied
  * Other hosts: install from https://nodejs.org/ (LTS v22)

HOW TO RUN
----------
1. Unzip fully:
     unzip wix-automator-linux-portable-slim-v5.4.zip
2. cd wix-automator/
3. bash start.sh        (or: chmod +x start.sh && ./start.sh)
4. Open http://localhost:3000/   (bound 0.0.0.0:3000)
5. Log in with:  User = NMJ   Password = NMJ

Node detection order in start.sh:
  1. node-portable/bin/node        (if you drop in a bundled node later)
  2. /opt/zcode/rt/runtime/node    (z code sandbox — v22.16.0)
  3. `command -v node`             (your system Node — must be v22.x)

WHAT WAS REMOVED (vs the full 56 MB build)
------------------------------------------
- node-portable/  (the 111 MB bundled Node binary — use the host's Node instead)
- Unused node_modules: acorn, source-map, @jridgewell/*, tar-fs,
  prebuild-install, @types/*, etc.
- better-sqlite3/deps/ (9.6 MB SQLite amalgamation source — build-only)
- better-sqlite3/src/ (C++ source — build-only)
- *.map files in artifacts (dev-only source maps)

WHAT WAS KEPT (the runtime minimum)
-----------------------------------
- better-sqlite3 (native .node + lib/ — the SQLite driver)
- sharp + @img/sharp-libvips-linux-x64 + @img/sharp-linux-x64 + @img/colour
  (image processing, linux-x64 native binaries)
- mongodb + bson + @mongodb-js/saslprep + mongodb-connection-string-url
  (the auth service requires the mongodb driver to be present)
- nodemailer + supports-color (email sending)
- detect-libc, semver (sharp's JS deps)
- bindings, file-uri-to-path (locate native .node binaries)

NOTES
-----
- Database ships at db/custom.db (pre-seeded with the NMJ/NMJ login).
- Control inbox (for "Test All API Keys") was removed before packaging.
  Configure it in the UI after first launch: Test-All -> Gmail + app password.
- Stop the server: Ctrl+C in the terminal that ran start.sh.
- If you hit "Cannot find module 'X'" on a non-z-code host, you likely have a
  Node version != v22. Install Node v22.x (ABI 127) — the native modules are
  prebuilt for that ABI.

WHAT'S NEW (v5.5)
-----------------
1. INVOICE TAB NOW WORKS (Wix Invoices v4).
   v5.4's Invoice tab used the Wix Payment Links API, which returns
   HTTP 428 "Pay Links feature not enabled" on most accounts. v5.5
   switches it to the Wix Invoices v4 API (create DRAFT -> publish ->
   send). This is a SEPARATE API that does NOT require the Pay Links
   feature, so invoices are created and the customer is emailed the
   invoice ("New invoice from <your business>") with a View/Pay link.

2. INVOICE BLAST (bulk send to an email list, like RSVP).
   Open the dashboard and click the floating "Invoice Blast" button
   (bottom-right of any tab), or go to http://localhost:3000/invoice-blast.html
   Features:
   - Paste a recipient list (one per line: [name],email,[amount],[description])
   - Amount: fixed, random-in-range, or per-line
   - Description pool: one per line, random pick per recipient,
     with placeholders {name} {email} {amount} {n}
   - Currency, due-in-days, concurrency (1-10), jitter, retries,
     randomize issue date
   - Per recipient: a Wix contact is created/found, an invoice is
     created (DRAFT), published, and emailed. Contact/create/send
     each retry independently on transient proxy failures. Proxies
     and browser fingerprints rotate per request (inherited from the
   - app), so sends look natural and are resilient.
   - Live results table: per-recipient status (SENT / created-no-email
     / failed), invoice id, attempt counts, elapsed ms, errors.

   API (for scripting): POST /api/invoices/blast
     { apiKeyId, siteId, recipients:[{email,firstName?,lastName?,amount?,description?}],
       currency?, amount?, amountMin?, amountMax?, description?, descriptions[]?,
       dueDays?, concurrency?, jitterMs?, retryCount?, randomizeIssueDays? }
     -> { success, total, sent, failed, results:[{n,email,amount,description,
            ok,emailSent,invoiceId,invoiceNumber,viewUrl,error,ms,...}] }

NOTE on the Invoice tab single-invoice create:
   It now returns the created invoice id + emailSent=true. The old
   "Pay Links feature not enabled" 428 message path is gone.

RSVP / Guest Invite automation is unchanged.
