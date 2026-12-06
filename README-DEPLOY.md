# Deploy Wix Automator v5.9 to Render (via GitHub)

## Build Command: `npm install`

**IMPORTANT**: The build command is `npm install` (NOT `true`).

- `npm install` downloads all 5 dependencies (better-sqlite3, mongodb, nodemailer, sharp, supports-color) + 51 transitive deps
- `better-sqlite3` and `sharp` use `prebuild-install` which downloads prebuilt binaries for Node v22 / linux-x64 — no C++ compilation needed
- `node_modules/` is NOT committed to git (excluded via `.gitignore`) — Render installs it fresh on each deploy
- The old v5.5 used `buildCommand: 'true'` because it committed `node_modules/` to git — this is no longer the case

## What works where
| Concern | Render free | Render Starter ($7/mo) + Disk ($1/mo) |
|---|---|---|
| Native modules (better-sqlite3, sharp) | ✅ npm install + prebuild-install | ✅ |
| Auth (NMJ login) | ✅ self-contained in the bundle | ✅ |
| Dashboard + Invoice Blast + RSVP + Ticketed Events | ✅ | ✅ |
| SQLite DB (api_keys, proxies, logs) | ⚠️ ephemeral — DB resets on each deploy | ✅ persistent on Disk |
| Activity logs / blast history | ⚠️ lost on restart | ✅ persisted |
| Proxies from Render's egress IP | ✅ username/password-auth proxies work from any IP | same |

> The DB ships pre-seeded with your Wix API key + 10 proxies. On the free plan, the DB
> resets to the shipped seed on each deploy (any changes made via the dashboard are lost).
> On Starter+Disk, the DB persists across deploys.

---

## Steps

### 1. Push to GitHub
Unzip `wix-automator-v5.9.15.zip`, then:
```bash
cd wix-automator
git init && git add -A && git commit -m "Wix Automator v5.9"
git remote add origin https://github.com/<you>/wix-automator.git
git push -u origin main
```
> `node_modules/` is EXCLUDED from git (via `.gitignore`). Render installs it via `npm install`.
> The DB (`db/custom.db`) IS committed — it has your API key + 10 proxies pre-seeded.

### 2. Create the Render service
In Render: **New → Blueprint** → connect your GitHub repo. Render reads `render.yaml`
automatically. Or set these manually:

| Field | Value |
|---|---|
| Runtime | Node |
| Build Command | `npm install` |
| Start Command | `bash start-render.sh` |
| Node version | `22.16.0` (set via env `NODE_VERSION`, or `.nvmrc` is auto-detected) |
| Plan | Free (ephemeral DB) or Starter + Disk (persistent DB — see `render.yaml`) |

### 3. Environment variables (OPTIONAL — DB is pre-seeded)
| Key | Value | Notes |
|---|---|---|
| `WIX_API_KEY` | your `IST.eyJ...` JWT | Only needed to OVERRIDE the shipped key |
| `WIX_ACCOUNT_ID` | your Wix account id | Only needed to OVERRIDE the shipped account |
| `PROXY_LIST` | JSON array of proxies | Only needed to OVERRIDE the shipped proxies |
| `NODE_VERSION` | `22.16.0` | Already set in render.yaml |

On first boot, `start-render.sh` runs `scripts/seed-from-env.js`, which inserts the API
key + proxies from env vars into the SQLite DB (idempotent — only if missing). If env
vars are not set, the shipped DB values are used as-is.

### 4. (Optional) Persistent DB on Starter plan
Edit `render.yaml`, uncomment the `disks:` block, set `plan: starter`, and redeploy.
The DB then lives on `/opt/render/data/db/custom.db` and survives deploys/restarts.

### 5. Open the app
Render gives you a URL like `https://wix-automator.onrender.com`. Log in with
your credentials. Use the tabs for:
- **RSVP Events** — bulk create sites + RSVP events + send invitations
- **Ticketed Events** — same but with complimentary ticket orders
- **Invoice Blast** (at `/invoice-blast.html`) — bulk send custom invoices
- **Products & Orders** — create products + place orders
- **Proxy Settings** — manage rotating proxies

---

## Verifying the proxies work from Render
After deploy, open the app → **Invoice Blast** → send 1 test invoice. If it fails with
"fetch failed" repeatedly, check that proxies are enabled (Proxy Settings tab → ON).
The 10 seeded proxies use username/password auth which works from any IP including Render.

## Local pre-flight (optional)
```bash
cd wix-automator
npm install
bash start.sh   # then open http://localhost:3000
```

## Files added for Render
- `.nvmrc` — pins Node 22
- `.gitignore` — excludes node_modules/ from git
- `package.json` — 5 deps, `engines.node: 22.x`, `scripts.start:render`
- `render.yaml` — Render Blueprint (buildCommand: `npm install`, startCommand, env vars, optional disk)
- `start-render.sh` — Render launcher (Node resolution, PORT, persistent-disk DB, env-seed)
- `scripts/seed-from-env.js` — seeds Wix key + proxies from env into the SQLite DB
