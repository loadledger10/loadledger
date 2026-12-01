# Load Ledger

Load Ledger is a Node.js, Express, EJS, and SQLite app for recording sugarcane loads.

## Run locally

Requires Node.js 24.9 or newer.

```powershell
npm install
npm start
```

Open `http://localhost:3000`. On the first visit, create the administrator account at `/setup`. After sign-in, administrators use `/admin` and staff use `/staff`. Usernames are 3-30 letters, numbers, dots, underscores, or hyphens; passwords must be at least 12 characters.

Staff can create their own accounts at `/register` with a username and password of their choice. Self-registered accounts are always staff; only an administrator can create or manage administrator accounts. Staff pages show loads posted today in East Africa Time, with search by lorry number and filters by payment status, and provide a form for sending problem reports to the administrator. Staff cannot post loads, view older loads or totals, or change payment statuses. Administrators have a separate dashboard with all loads, staff messages, totals, account management, backups, and status controls.

## Backups

Administrators can download a ZIP backup from **Backup**. The archive contains a consistent SQLite database snapshot, receipt photos referenced by saved loads, and restore notes. Backups are manual downloads; keep them somewhere secure. Active sign-in sessions are excluded.

The live database is stored in `data/loads.sqlite`; uploaded receipts are stored in `public/uploads/`. Keep both safe and include them in your regular backup routine.

## Deployment

Use HTTPS when exposing the app outside a trusted local network. If HTTPS terminates at a reverse proxy, set `TRUST_PROXY=1` only when the proxy is trusted so secure session cookies are enabled. Keep the SQLite database and uploaded receipts on persistent storage.
