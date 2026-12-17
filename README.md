# Arena Club Vendors

Vendor portal: vendors scan graded slabs (Card Ladder values), build PO collections and copy them to Google Sheets. Arena Club Buying and Receiving move each PO through In Review → Review In Progress → Finalize Sheet → Approved → In Transit → Arrived → Processing → Pending Payment → Paid.

## Files
- `index.html` – the whole app (built from `src/template.html` by `python3 build.py`)
- `api/auth.js` – sign in, create account, sign out (hashed passwords, 30-day sessions)
- `api/state.js` – POs, monthly budgets, receiving scans and users, with role checks on the server
- `api/cardladder.js` – Card Ladder `/estimate` proxy (key stays on the server)
- `api/duplicates.js` – Arena Club copies on hand, from Metabase question 36730
- `api/sheet-write.js` + `apps-script/Code.gs` – **Send to Sheet**: writes each card into the PO's Google Sheet by Cert Number (updates the row if the cert is there, otherwise adds it to the first empty row of the $500+ / $100–$499 / $10–$99 section). Fills Grading Company, Cert, Description, CL Last Sale Date, CL Confidence, CL EV and Comp; never touches formula columns.
- `api/sheet.js` – reads a PO's Google Sheet (TCG Template layout) and returns Comp / AC Comp / CL EV per cert for **Pull comps**. The sheet must be shared "Anyone with the link can view".
- `api/_lib/db.js` – Neon connection; creates the tables on first use
- `manifest.webmanifest`, `icon-192.png`, `icon-512.png` – "Add to Home Screen" as a full-screen app

## Deploy on Vercel
1. Put this folder in a GitHub repo and import it in Vercel (Framework preset: **Other**, no build command).
2. Create a Neon database (vercel.com → Storage → Neon, or neon.tech) so `DATABASE_URL` is set on the project.
3. Add environment variables (Settings → Environment Variables):
   - `DATABASE_URL` – Neon connection string (added for you if you use Vercel Storage)
   - `SUPER_ADMIN_PASSWORD` – password for alan@arenaclub.com on the first run (default `alan123`)
   - `CARDLADDER_API_KEY` – Card Ladder key
   - `METABASE_HOST` – `https://arena-club.metabaseapp.com`
   - `METABASE_API_KEY` – Metabase API key
   - `SHEETS_WRITE_URL`, `SHEETS_WRITE_SECRET` – for Send to Sheet (see below)
   - `SUPERTOKENS_CONNECTION_URI`, `SUPERTOKENS_API_KEY`, `ADMIN_SESSION_USER_ID`, `ADMIN_API_BASE` – Arena admin (same values as ORDER-BOT). Keeps the admin PO in step: last package confirmed → Status Received + Received Date; Complete Processing → Payment Due; Mark Paid → Paid. Optional `ADMIN_STATUS_PAYMENT_DUE` / `ADMIN_STATUS_PAID` if admin's values differ from payment_due / paid. Admin login: sessions are made in admin's own SuperTokens tenant `arena-admin` (default; `ADMIN_SESSION_TENANT_ID` overrides) with the admin user's roles and permissions; set `ADMIN_SESSION_MFA_DONE=true` if that user signs in with two-step (same as ev-bot). Optional: `ADMIN_RECEIVED_DRY_RUN=1` (test without saving), `ADMIN_PO_QUESTION_ID` (default 47554, finds the PO by number)
   - `SHEET_COST_CELL` (optional, default `CC18`) – fallback cell for Purchase cost. Normally found automatically: the "Grand Total" row under "SUM of Purchase Cost" (TCG sheets CC18, Sports sheets CF18)

## Send to Sheet setup (one time, about 5 minutes)
1. Go to script.google.com → **New project**, paste `apps-script/Code.gs`, save.
2. **Project Settings → Script properties → Add**: `SECRET` = any long random text.
3. **Deploy → New deployment → Web app**: Execute as **Me**, Who has access **Anyone** → Deploy → authorize → copy the `/exec` URL.
4. In Vercel add `SHEETS_WRITE_URL` = that URL and `SHEETS_WRITE_SECRET` = the same text as `SECRET`. Redeploy.
The script runs as you, so it can write to every PO sheet you can edit; nothing else needs sharing.
4. Deploy. The first request creates the tables and three starting accounts:
   alan@arenaclub.com (Super Admin, password from `SUPER_ADMIN_PASSWORD`, else `alan123`) and one vendor, slabsource@yahoo.com (`ss123`). Add more vendors and team members from the Vendors and Users pages.
   Change or remove them once you are in.

## Checks after deploy
- `/api/cardladder?cert=148847812&grader=psa` → Card Ladder JSON
- `/api/duplicates?columns=1` (signed in, send the Bearer token) → the Metabase question's column names
- Add `?preview=1` to the address to get the phone/desktop preview frame and the Demo controls.

## Copy to Sheet layout (TCG Template V7.7)
Rows paste at Grading Company: column **E** ($500+), **AA** ($100–$499), **AW** ($10–$99). Each row fills Grading Company, Cert Number, Description, CL Last Sale Date, CL Confidence, CL EV (E–J in the $500+ block).

## Notes
- On `*.vercel.app` the app runs live (Neon + Card Ladder). Add a custom domain to `LIVE_HOSTS` in the source.
- New @arenaclub.com sign-ups start as Members and stay off until a Super Admin turns them on.
- The claude.ai preview and local files run in demo mode with sample data.

## Barcode reader
`vendor/zxing-reader.js` + `vendor/zxing_reader.wasm` are zxing-wasm 3.1.8 (MIT, see `vendor/zxing-wasm-LICENSE`). The live site loads them from `/vendor/` so slab barcodes decode on iPhone Safari, which has no built-in barcode reader.

`vendor/tess/` is Tesseract.js 5.1.1 (Apache-2.0, see `vendor/tess/LICENSE-tesseract.js`) with the English model. When a slab barcode can’t be read, the app reads the cert number from the label with it.

- `PO_COST_CELLS` (optional, default `CB21,CC21,CB22,CC22`): where Items Check → Reject (on "Confirm · write to sheet") writes OG COST / PRICE DIFF on the PO sheet. Rejects also tick the cert's Pass box (red row), comment each bucket's "SUM of Total Cards" cell, and keep an "Issues" tab (Cert, Bucket, Description, Comp, Sport, Rejection, Rejection Date, Rejected By), and set the Operations Order List "Sheet Cost" (F) = cost after rejects (G "$ Diff" formula does the rest; E "Cost" filled only if empty). Needs the latest Code.gs (action `pocost`).


## Admin login troubleshooting (same fixes as ev-bot)
- **403 "invalid claim … arena-admin-tenant":** admin only accepts sessions in its own tenant, `arena-admin`. The app now creates sessions there by default. If `ADMIN_SESSION_TENANT_ID` is set to anything else (e.g. `public`), change it to `arena-admin` or delete it, then redeploy.
- **403 with st-mfa:** set `ADMIN_SESSION_MFA_DONE=true` and redeploy.
- **403 with st-role / st-perm:** the admin user's roles and permissions are added to the session automatically; if it still fails, that user lacks the role in admin.
