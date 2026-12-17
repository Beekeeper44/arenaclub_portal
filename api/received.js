// POST /api/received {po:"4746", step:"received"|"payment_due"|"paid", date:{y,m,d}, url:<Order List sheet>, adminId?}
//   received    – last package confirmed / Mark Arrived: Admin Status → Received + Received Date (if empty) + sheet column L
//   payment_due – Complete Processing: Admin Status → Payment Due
//   paid        – Mark Paid: Admin Status → Paid
//   Admin's status values (captured): transit, received; payment_due and paid can be overridden with
//   ADMIN_STATUS_PAYMENT_DUE / ADMIN_STATUS_PAID if admin names them differently.
// The last package of a PO was confirmed on the Receiving scan: set the PO's Received Date in Arena admin
// and Date Rcv'd (column L) on the Operations Order List, together. Admins and super admins only.
//
// Admin (captured 2026-12-04 from Edit Purchase Order → Save Changes):
//   PATCH {ADMIN_API_BASE}/admin/purchase-order/<PO uuid>
//   body: { vendor, category, paymentMethod, invoiceLink, orderDate, paymentDate, quickbooksTransactionLink,
//           receivedDate:"2026-12-05T08:00:00.000Z", status, transactionAmountCents }
//   admin sends the whole form, so the current PO is read first and sent back unchanged except receivedDate.
// PO number → uuid: Metabase question 47554 (ORDER-BOT PO Lookup, variable po_number), or `adminId` if the app has it.
// ADMIN_RECEIVED_DRY_RUN=1 → do everything except the PATCH (returns the body it would send).
const { init, currentUser, readBody, send, fail, err } = require('./_lib/db');
const { callScript } = require('./_lib/script');
const { adminFetch, env } = require('./_lib/admin');

const FIELDS = ['vendor', 'category', 'paymentMethod', 'invoiceLink', 'orderDate', 'paymentDate', 'quickbooksTransactionLink', 'receivedDate', 'status', 'transactionAmountCents'];
const STATUS = { received: () => env('ADMIN_STATUS_RECEIVED', 'received'), payment_due: () => env('ADMIN_STATUS_PAYMENT_DUE', 'payment_due'), paid: () => env('ADMIN_STATUS_PAID', 'paid') };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ids = new Map(); // PO number -> admin uuid (warm instances)

// Midnight of that day in Arena's time zone, as admin's date picker saves it (12/05 → 2026-12-05T08:00:00.000Z).
function midnightIso(y, m, d, tz = env('ADMIN_TZ', 'America/Los_Angeles')) {
  const guess = Date.UTC(y, m - 1, d, 12);
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(new Date(guess)).find(x => x.type === 'timeZoneName');
  const mm = /GMT([+-])(\d{2}):?(\d{2})?/.exec(p && p.value || '') || [];
  const off = mm[1] ? (mm[1] === '-' ? -1 : 1) * (Number(mm[2]) * 60 + Number(mm[3] || 0)) : 0;
  return new Date(Date.UTC(y, m - 1, d) - off * 60000).toISOString();
}

async function metabasePo(n) {
  const host = env('METABASE_HOST').replace(/\/$/, ''), key = env('METABASE_API_KEY'), qid = env('ADMIN_PO_QUESTION_ID', '47554');
  if (!host || !key) throw err(500, 'METABASE_HOST / METABASE_API_KEY are not set');
  const h = { 'x-api-key': key, 'content-type': 'application/json' };
  const card = await fetch(`${host}/api/card/${qid}`, { headers: h }).then(r => r.ok ? r.json() : null).catch(() => null);
  const p = card && (card.parameters || []).find(x => /po_?number/i.test(x.slug || x.name || '')) || null;
  const tag = 'po_number', shapes = [];
  if (p) shapes.push({ id: p.id, type: p.type, target: p.target, value: p.type && /number/.test(p.type) ? Number(n) : String(n) });
  shapes.push({ type: 'category', target: ['variable', ['template-tag', tag]], value: String(n) }, { type: 'number/=', target: ['variable', ['template-tag', tag]], value: [Number(n)] });
  let last = '';
  for (const s of shapes) {
    const r = await fetch(`${host}/api/card/${qid}/query`, { method: 'POST', headers: h, body: JSON.stringify({ parameters: [s] }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.data && !j.error) {
      const cols = j.data.cols.map(c => String(c.name).toLowerCase()), row = (j.data.rows || [])[0];
      if (!row) return null;
      const o = Object.fromEntries(cols.map((c, i) => [c, row[i]]));
      return String(o.po_id || o.id || '');
    }
    last = j.message || j.error || `Metabase ${r.status}`;
  }
  throw err(502, 'PO lookup (Metabase ' + qid + '): ' + last);
}

async function writeAdmin(n, date, adminId, step) {
  let id = UUID.test(adminId || '') ? adminId : ids.get(n);
  if (!id) id = await metabasePo(n);
  if (!id || !UUID.test(id)) return { error: `PO ${n} was not found in admin` };
  ids.set(n, id);
  const want = midnightIso(date.y, date.m, date.d);
  const cur = await adminFetch(`/admin/purchase-order/${id}`);
  if (cur.status === 403 && cur.hint) return { error: cur.hint, id };
  let body;
  if (cur.ok && cur.json && cur.json.id) {
    if (Number(cur.json.number) && String(cur.json.number) !== n) return { error: `Admin PO ${id} is #${cur.json.number}, not #${n}` };
    body = {}; FIELDS.forEach(k => { if (cur.json[k] !== undefined) body[k] = cur.json[k]; });
  } else body = {}; // couldn't read it: send only what changes (PATCH)
  const status = STATUS[step]();
  const keepDate = step === 'received' && cur.ok && cur.json && cur.json.receivedDate;
  if (step === 'received' && !keepDate) body.receivedDate = want;
  body.status = status;
  if (cur.ok && cur.json && cur.json.status === status && (step !== 'received' || keepDate)) return { ok: true, skipped: true, id, status, value: cur.json.receivedDate || null };
  if (env('ADMIN_RECEIVED_DRY_RUN') === '1') return { ok: true, dry: true, id, body, read: cur.ok };
  const r = await adminFetch(`/admin/purchase-order/${id}`, { method: 'PATCH', body });
  if (!r.ok) return { error: r.hint || `Admin answered ${r.status}${r.json && r.json.message ? ': ' + r.json.message : ''}`, id };
  return { ok: true, id, status: (r.json && r.json.status) || status, dateKept: !!keepDate, value: (r.json && r.json.receivedDate) || body.receivedDate || null };
}

async function writeSheet(url, n, date) {
  const target = env('SHEETS_WRITE_URL'), secret = env('SHEETS_WRITE_SECRET');
  if (!target || !secret) return { error: 'SHEETS_WRITE_URL / SHEETS_WRITE_SECRET are not set' };
  const sheetId = (String(url).match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || [])[1];
  if (!sheetId) return { error: 'No Order List sheet link' };
  const gid = (String(url).match(/[#?&]gid=(\d+)/) || [])[1] || '';
  const j = await callScript(target, JSON.stringify({ secret, sheetId, gid, action: 'opsdate', po: n, field: 'rcvd', date }));
  return j.error ? { error: j.error } : j;
}

module.exports = async (req, res) => {
  try {
    await init();
    const me = await currentUser(req);
    if (!me) throw err(401, 'Not signed in');
    if (req.method === 'GET' && req.query && req.query.check) { // admin-only check, writes nothing
      if (!['super', 'admin'].includes(me.role)) throw err(403, 'Admins only');
      const n = String(req.query.check).replace(/\D/g, '').slice(0, 12), out = { po: n, you: { email: me.email, role: me.role } };
      out.env = Object.fromEntries(['SUPERTOKENS_CONNECTION_URI', 'SUPERTOKENS_API_KEY', 'ADMIN_SESSION_USER_ID', 'ADMIN_API_BASE', 'METABASE_HOST', 'METABASE_API_KEY', 'ADMIN_RECEIVED_DRY_RUN'].map(k => [k, !!env(k)]));
      try { out.poId = await metabasePo(n); out.lookup = out.poId ? 'ok' : 'PO not found in Metabase ' + env('ADMIN_PO_QUESTION_ID', '47554'); } catch (e) { out.lookup = e.message; }
      if (out.poId) { try { const g = await adminFetch(`/admin/purchase-order/${out.poId}`); out.adminRead = g.status; out.adminNow = g.json ? { number: g.json.number, status: g.json.status, receivedDate: g.json.receivedDate } : (g.text || '').slice(0, 200); } catch (e) { out.adminRead = e.message; } }
      return send(res, 200, out);
    }
    if (req.method !== 'POST') throw err(405, 'POST only');
    if (!['super', 'admin'].includes(me.role)) throw err(403, 'Only admins and super admins update the PO in admin');
    const b = await readBody(req);
    const n = String(b.po || '').replace(/\D/g, '').slice(0, 12);
    if (!n) throw err(400, 'Need the Order List PO number');
    const step = ['received', 'payment_due', 'paid'].includes(b.step) ? b.step : 'received';
    const d = b.date || {}, date = { y: +d.y || 0, m: +d.m || 0, d: +d.d || 0 };
    if (!(date.y > 2000 && date.m >= 1 && date.m <= 12 && date.d >= 1 && date.d <= 31)) throw err(400, 'Bad date');
    const wrap = p => p.catch(e => ({ error: e.message }));
    const [admin, sheet] = await Promise.all([wrap(writeAdmin(n, date, String(b.adminId || ''), step)), b.url && step === 'received' ? wrap(writeSheet(b.url, n, date)) : Promise.resolve(null)]);
    return send(res, 200, { po: n, step, admin, sheet });
  } catch (e) { return fail(res, e); }
};
