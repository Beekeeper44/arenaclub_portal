// POST /api/sheet-write {url, cards:[...], includeComp}  -> writes rows into the PO's Google Sheet
// through the Apps Script web app in apps-script/Code.gs (runs as the sheet owner).
// Env: SHEETS_WRITE_URL (the Apps Script /exec URL), SHEETS_WRITE_SECRET (same text as the script's SECRET property).
const { init, currentUser, readBody, send, fail, err } = require('./_lib/db');
const { callScript } = require('./_lib/script');

module.exports = async (req, res) => {
  try {
    await init();
    if (req.method === 'GET' && req.query && req.query.token) { // short-lived signed pass so the browser can call the Apps Script directly (faster)
      if (!(await currentUser(req))) throw err(401, 'Not signed in');
      const exec = String(process.env.SHEETS_WRITE_URL || '').trim(), secret = String(process.env.SHEETS_WRITE_SECRET || '').trim().replace(/^["']|["']$/g, '');
      if (!exec || !secret) throw err(500, 'SHEETS_WRITE_URL / SHEETS_WRITE_SECRET are not set');
      const url = String(req.query.url || ''); const sheetId = (url.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || [])[1];
      if (!sheetId) throw err(400, 'This PO has no Google Sheet link');
      const gid = (url.match(/[#?&]gid=(\d+)/) || [])[1] || '', exp = Date.now() + 30 * 60 * 1000;
      const sig = require('crypto').createHmac('sha256', secret).update(sheetId + '|' + exp).digest('base64url');
      return send(res, 200, { exec, sheetId, gid, exp, sig });
    }
    if (req.method === 'GET') { // /api/sheet-write?check=1 → is the Apps Script reachable?
      const target = process.env.SHEETS_WRITE_URL; if (!target) throw err(500, 'SHEETS_WRITE_URL is not set');
      const j = await callScript(target, null); return send(res, 200, { reachable: true, script: j, secretSet: !!process.env.SHEETS_WRITE_SECRET });
    }
    if (req.method !== 'POST') throw err(405, 'POST only');
    const who = await currentUser(req); if (!who) throw err(401, 'Not signed in');
    const target = String(process.env.SHEETS_WRITE_URL || '').trim(), secret = String(process.env.SHEETS_WRITE_SECRET || '').trim().replace(/^["']|["']$/g, '');
    if (!target || !secret) throw err(500, 'SHEETS_WRITE_URL / SHEETS_WRITE_SECRET are not set');
    const b = await readBody(req);
    const url = String(b.url || '');
    const sheetId = (url.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || [])[1];
    if (!sheetId) throw err(400, 'This PO has no Google Sheet link');
    const gid = (url.match(/[#?&]gid=(\d+)/) || [])[1] || '';
    const cards = (Array.isArray(b.cards) ? b.cards : []).slice(0, 50000).map(c => ({
      cert: String(c.cert || '').replace(/\D/g, ''), grader: String(c.grader || '').slice(0, 10), desc: String(c.desc || '').slice(0, 300),
      lastSale: String(c.lastSale || '').slice(0, 20), confidence: c.confidence ?? '', clEv: c.clEv ?? '', comp: c.comp ?? '',
    })).filter(c => c.cert);
    if (b.action === 'opscost') { // Operations Order List: purchase cost in column E
      const j = await callScript(target, JSON.stringify({ secret, sheetId, gid, action: 'opscost', po: String(b.po || '').replace(/\D/g, '').slice(0, 12), cost: Number(b.cost) || 0, overwrite: !!b.overwrite }));
      if (j.error) throw err(400, 'Sheet: ' + j.error); return send(res, 200, j);
    }
    if (b.action === 'opsaccept') { // Buying accepted: sheet link (H) + purchase cost (E) in one call
      const j = await callScript(target, JSON.stringify({ secret, sheetId, gid, action: 'opsaccept', po: String(b.po || '').replace(/\D/g, '').slice(0, 12), url: String(b.link || '').slice(0, 500), title: String(b.title || '').slice(0, 200), cost: b.cost == null ? null : Number(b.cost) || 0 }));
      if (j.error) throw err(400, j.error); return send(res, 200, j);
    }
    if (b.action === 'opslink') { // Operations Order List: link the PO's own sheet in column H
      const j = await callScript(target, JSON.stringify({ secret, sheetId, gid, action: 'opslink', po: String(b.po || '').replace(/\D/g, '').slice(0, 12), url: String(b.link || '').slice(0, 500), title: String(b.title || '').slice(0, 200), overwrite: !!b.overwrite }));
      if (j.error) throw err(400, 'Sheet: ' + j.error); return send(res, 200, j);
    }
    if (b.action === 'opsdate') {
      if (b.field !== 'proc' && !['super', 'admin'].includes(who.role)) throw err(403, 'Only admins and super admins set the received date'); // Operations Order List: Date Rcv'd / Date Proc for one PO number
      const d = b.date || {}, dt = { y: +d.y || 0, m: +d.m || 0, d: +d.d || 0 };
      const j = await callScript(target, JSON.stringify({ secret, sheetId, gid, action: 'opsdate', po: String(b.po || '').replace(/\D/g, '').slice(0, 12), field: b.field === 'proc' ? 'proc' : 'rcvd', date: dt, overwrite: !!b.overwrite }));
      if (j.error) throw err(400, 'Sheet: ' + j.error); return send(res, 200, j);
    }
    if (b.action === 'pocost') { // PO buying sheet: OG COST (CB21/CC21), PRICE DIFF (CB22/CC22) and Pass ticks on rejected certs
      const og = b.og == null ? null : Number(b.og), diff = Number(b.diff) || 0; if (og != null && !(og >= 0)) throw err(400, 'Bad OG cost');
      const cells = String(process.env.PO_COST_CELLS || 'CB21,CC21,CB22,CC22').split(',').map(x => x.trim().toUpperCase());
      const certs = a => (Array.isArray(a) ? a : []).map(x => String(x).replace(/\D/g, '')).filter(x => x.length >= 6).slice(0, 3000);
      const po = String(b.po || '').replace(/\D/g, '').slice(0, 12);
      // Operations Order List "Sheet Cost" (F) runs at the same time as the PO sheet write
      let opsP = null;
      if (po && og != null) {
        const ops = String(process.env.OPS_SHEET_URL || 'https://docs.google.com/spreadsheets/d/1bg9BZufjr5cXDlKLuRkzOD0KgZbwqzWE0U8Sfwz502U/edit?gid=403292730');
        const oid = (ops.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || [])[1], ogid = (ops.match(/[#?&]gid=(\d+)/) || [])[1] || '';
        // Sheet Cost = the PO sheet's Grand Total of "SUM of Purchase Cost" (sent by the app as sheetCost), else OG − diff
        const sc = Number(b.sheetCost) > 0 ? Number(b.sheetCost) : og - diff;
        opsP = callScript(target, JSON.stringify({ secret, sheetId: oid, gid: ogid, action: 'opssheetcost', po, cost: Math.round(sc * 100) / 100, og })).catch(e => ({ error: e.message }));
        opsP.args = { oid, ogid, sc };
      }
      const j = await callScript(target, JSON.stringify({ secret, sheetId, gid, action: 'pocost', og: og == null ? null : Math.round(og * 100) / 100, diff: Math.round(diff * 100) / 100, cells, passOn: certs(b.passOn), passOff: certs(b.passOff), buckets: b.buckets && typeof b.buckets === 'object' ? Object.fromEntries(Object.entries(b.buckets).slice(0, 3000).filter(([k, v]) => ['hi', 'mid', 'low'].includes(v)).map(([k, v]) => [String(k).replace(/\D/g, ''), v])) : null, damages: Array.isArray(b.damages) ? b.damages.slice(0, 3000).map(r => ({ cert: String(r.cert || '').replace(/\D/g, ''), desc: String(r.desc || '').slice(0, 300), comp: r.comp == null || r.comp === '' ? '' : Number(r.comp) || 0, sport: String(r.sport || '').slice(0, 60), reason: String(r.reason || '').slice(0, 80), bucket: String(r.bucket || '').slice(0, 20), date: Number(r.date) || '', by: String(r.by || '').slice(0, 120) })) : null, notes: b.notes && typeof b.notes === 'object' ? Object.fromEntries(['hi', 'mid', 'low'].filter(k => b.notes[k] != null).map(k => [k, String(b.notes[k]).slice(0, 300)])) : null }));
      if (j.error && /unknown action/i.test(j.error)) throw err(502, 'Update the Apps Script (Code.gs) so it can write OG COST / PRICE DIFF');
      if (j.error) throw err(400, 'Sheet: ' + j.error);
      if (opsP) { j.ops = await opsP; const A = opsP.args; // the sheet's live Grand Total changed since the app read it: send that instead
        if (j.total != null && Math.abs(j.total - A.sc) > 0.004) j.ops = await callScript(target, JSON.stringify({ secret, sheetId: A.oid, gid: A.ogid, action: 'opssheetcost', po, cost: Math.round(j.total * 100) / 100, og })).catch(e => ({ error: e.message })); }
      return send(res, 200, j);
    }
    if (b.action === 'log') { // one row on the sheet's "ACV Log" tab
      const r = b.row || {}, row = {}; ['at', 'po', 'name', 'vendor', 'event', 'detail', 'by'].forEach(k => { row[k] = String(r[k] || '').slice(0, 300); });
      const j = await callScript(target, JSON.stringify({ secret, sheetId, gid, action: 'log', row }));
      if (j.error) throw err(400, 'Sheet: ' + j.error); return send(res, 200, j);
    }
    if (!cards.length) throw err(400, 'No cards to write');
    const payload = JSON.stringify({ secret, sheetId, gid, cards, includeComp: !!b.includeComp, bucket: ['500', '100', '1'].includes(String(b.bucket)) ? String(b.bucket) : '', wid: String(b.wid || '').slice(0, 80), by: String(b.by || '').slice(0, 120) });
    const j = await callScript(target, payload);
    if (j.error && /not allowed/i.test(j.error)) throw err(403, 'Sheet writer refused the secret. In Apps Script → Project Settings → Script properties, SECRET must be exactly the same text as SHEETS_WRITE_SECRET in Vercel (no quotes or spaces). After changing Vercel, redeploy the site.');
    if (j.error) throw err(502, 'Sheet: ' + j.error);
    return send(res, 200, j);
  } catch (e) { return fail(res, e); }
};
