// POST /api/sheet-write {url, cards:[...], includeComp}  -> writes rows into the PO's Google Sheet
// through the Apps Script web app in apps-script/Code.gs (runs as the sheet owner).
// Env: SHEETS_WRITE_URL (the Apps Script /exec URL), SHEETS_WRITE_SECRET (same text as the script's SECRET property).
const { init, currentUser, readBody, send, fail, err } = require('./_lib/db');

module.exports = async (req, res) => {
  try {
    await init();
    if (req.method !== 'POST') throw err(405, 'POST only');
    if (!(await currentUser(req))) throw err(401, 'Not signed in');
    const target = process.env.SHEETS_WRITE_URL, secret = process.env.SHEETS_WRITE_SECRET;
    if (!target || !secret) throw err(500, 'SHEETS_WRITE_URL / SHEETS_WRITE_SECRET are not set');
    const b = await readBody(req);
    const url = String(b.url || '');
    const sheetId = (url.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || [])[1];
    if (!sheetId) throw err(400, 'This PO has no Google Sheet link');
    const gid = (url.match(/[#?&]gid=(\d+)/) || [])[1] || '';
    const cards = (Array.isArray(b.cards) ? b.cards : []).slice(0, 1000).map(c => ({
      cert: String(c.cert || '').replace(/\D/g, ''), grader: String(c.grader || '').slice(0, 10), desc: String(c.desc || '').slice(0, 300),
      lastSale: String(c.lastSale || '').slice(0, 20), confidence: c.confidence ?? '', clEv: c.clEv ?? '', comp: c.comp ?? '',
    })).filter(c => c.cert);
    if (!cards.length) throw err(400, 'No cards to write');
    // Apps Script answers with a redirect to the result; follow it.
    const r = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ secret, sheetId, gid, cards, includeComp: !!b.includeComp, bucket: ['500', '100', '1'].includes(String(b.bucket)) ? String(b.bucket) : '' }), redirect: 'follow' });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch (e) { throw err(502, 'Sheet writer did not answer with JSON. Check the Apps Script deployment (Execute as: Me, Who has access: Anyone).'); }
    if (j.error) throw err(/allowed/i.test(j.error) ? 403 : 502, 'Sheet: ' + j.error);
    return send(res, 200, j);
  } catch (e) { return fail(res, e); }
};
