// POST /api/sheet-write {url, cards:[...], includeComp}  -> writes rows into the PO's Google Sheet
// through the Apps Script web app in apps-script/Code.gs (runs as the sheet owner).
// Env: SHEETS_WRITE_URL (the Apps Script /exec URL), SHEETS_WRITE_SECRET (same text as the script's SECRET property).
const { init, currentUser, readBody, send, fail, err } = require('./_lib/db');

// Apps Script answers a POST with a 302 to script.googleusercontent.com; fetch that with GET to get the result.
async function callScript(target, payload) {
  if (/\/dev(\?|$)/.test(target)) throw err(500, 'SHEETS_WRITE_URL ends in /dev. Use the Web app URL that ends in /exec.');
  let r = await fetch(target, { method: payload ? 'POST' : 'GET', headers: payload ? { 'Content-Type': 'text/plain' } : {}, body: payload || undefined, redirect: 'manual' });
  for (let i = 0; i < 4 && r.status >= 300 && r.status < 400 && r.headers.get('location'); i++) r = await fetch(r.headers.get('location'), { redirect: 'manual' });
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) {
    const title = ((text.match(/<title>([^<]*)<\/title>/i) || [])[1] || '').trim();
    const where = String(r.url || '');
    if (/accounts\.google\.com|ServiceLogin|Sign in/i.test(where + ' ' + title + ' ' + text.slice(0, 2000)))
      throw err(502, 'The Apps Script asks for a Google sign-in. In Apps Script: Deploy → Manage deployments → Edit → Who has access: Anyone (not "Anyone with Google account" or "Anyone within Arena Club"), then Deploy.');
    if (/Script function not found: doPost/i.test(text)) throw err(502, 'The deployed Apps Script has no doPost. Paste the latest Code.gs, then Deploy → Manage deployments → Edit → Version: New version → Deploy.');
    if (/Script function not found: doGet/i.test(text)) throw err(502, 'The deployed Apps Script is an old version. Deploy → Manage deployments → Edit → Version: New version → Deploy.');
    if (r.status === 404) throw err(502, 'SHEETS_WRITE_URL was not found (404). Copy the Web app URL again from Deploy → Manage deployments.');
    throw err(502, `Sheet writer answered with a web page, not data (HTTP ${r.status}${title ? ', “' + title.slice(0, 80) + '”' : ''}). Check the Apps Script deployment: Execute as Me, Who has access Anyone.`);
  }
}

module.exports = async (req, res) => {
  try {
    await init();
    if (req.method === 'GET') { // /api/sheet-write?check=1 → is the Apps Script reachable?
      const target = process.env.SHEETS_WRITE_URL; if (!target) throw err(500, 'SHEETS_WRITE_URL is not set');
      const j = await callScript(target, null); return send(res, 200, { reachable: true, script: j, secretSet: !!process.env.SHEETS_WRITE_SECRET });
    }
    if (req.method !== 'POST') throw err(405, 'POST only');
    if (!(await currentUser(req))) throw err(401, 'Not signed in');
    const target = String(process.env.SHEETS_WRITE_URL || '').trim(), secret = String(process.env.SHEETS_WRITE_SECRET || '').trim().replace(/^["']|["']$/g, '');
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
    const payload = JSON.stringify({ secret, sheetId, gid, cards, includeComp: !!b.includeComp, bucket: ['500', '100', '1'].includes(String(b.bucket)) ? String(b.bucket) : '' });
    const j = await callScript(target, payload);
    if (j.error && /not allowed/i.test(j.error)) throw err(403, 'Sheet writer refused the secret. In Apps Script → Project Settings → Script properties, SECRET must be exactly the same text as SHEETS_WRITE_SECRET in Vercel (no quotes or spaces). After changing Vercel, redeploy the site.');
    if (j.error) throw err(502, 'Sheet: ' + j.error);
    return send(res, 200, j);
  } catch (e) { return fail(res, e); }
};
