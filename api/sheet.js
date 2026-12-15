// GET /api/sheet?url=<Google Sheet link>  -> comps per cert from the PO buying sheet (TCG Template layout)
// Reads the tab in the link (gid) as CSV. The sheet must be shared "Anyone with the link can view".
const { sql, init, currentUser, send, fail, err } = require('./_lib/db');
const { callScript } = require('./_lib/script');

function parseCSV(t) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"') q = true; else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const money = v => { const n = parseFloat(String(v || '').replace(/[$,\s]/g, '')); return isFinite(n) ? n : null; };

module.exports = async (req, res) => {
  try {
    await init();
    if (!(await currentUser(req))) throw err(401, 'Not signed in');
    let url = String(req.query.url || ''), found = null, rows = null;
    const poN = String(req.query.po || '').replace(/\D/g, '').slice(0, 12), fresh = req.query.fresh === '1';
    // Item Verify keeps a copy of each PO's sheet for 10 minutes (instant reloads); "Refresh" reads it again
    if (!url && poN && !fresh) {
      const [c] = await sql`SELECT data, extract(epoch from updated_at) t FROM acv_kv WHERE key = ${'ivsheet7:' + poN}`;
      if (c && c.data && Date.now() / 1000 - Number(c.t) < 600) return send(res, 200, { ...c.data, cached: true, age: Math.round(Date.now() / 1000 - Number(c.t)) });
    }
    // ?po=4735 → find that PO on the Operations Order List and follow its column H link to the buying sheet
    if (!url && poN) { const [u] = await sql`SELECT data FROM acv_kv WHERE key = ${'ivurl:' + poN}`; if (u && u.data && u.data.url) { url = u.data.url; found = u.data.found || null; } }
    if (!url && req.query.po) {
      const T = String(process.env.SHEETS_WRITE_URL || '').trim(), S = String(process.env.SHEETS_WRITE_SECRET || '').trim().replace(/^["']|["']$/g, '');
      if (!T || !S) throw err(500, 'SHEETS_WRITE_URL / SHEETS_WRITE_SECRET are not set');
      const ops = String(process.env.OPS_SHEET_URL || 'https://docs.google.com/spreadsheets/d/1bg9BZufjr5cXDlKLuRkzOD0KgZbwqzWE0U8Sfwz502U/edit?gid=403292730');
      const oid = (ops.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || [])[1], ogid = (ops.match(/[#?&]gid=(\d+)/) || [])[1] || '';
      let j = await callScript(T, JSON.stringify({ secret: S, sheetId: oid, gid: ogid, action: 'opsload', po: poN }));
      if (j.error && /unknown action/i.test(j.error)) j = await callScript(T, JSON.stringify({ secret: S, sheetId: oid, gid: ogid, action: 'opsfind', po: poN })); // older script
      if (j.error) throw err(/unknown action/i.test(j.error) ? 502 : 404, /unknown action/i.test(j.error) ? 'Update the Apps Script (Code.gs) to look up POs on the Order List' : j.error);
      url = j.url; found = { row: j.row, vendor: j.vendor || '' };
      if (Array.isArray(j.values)) rows = j.values.map(r => r.map(c => String(c ?? '')));
      await sql`INSERT INTO acv_kv (key, data, updated_at) VALUES (${'ivurl:' + poN}, ${JSON.stringify({ url, found })}::jsonb, now()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
    }
    const id = (url.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || [])[1];
    if (!id) throw err(400, 'Paste a docs.google.com spreadsheet link');
    const gid = (url.match(/[#?&]gid=(\d+)/) || [])[1] || ''; // no tab in the link → the script picks the tab with the Cert Number header
    // 1) Through the Apps Script (runs as you, so the sheet does not need link sharing)
    const target = String(process.env.SHEETS_WRITE_URL || '').trim(), secret = String(process.env.SHEETS_WRITE_SECRET || '').trim().replace(/^["']|["']$/g, '');
    let scriptErr = null;
    if (!rows && target && secret) {
      try { const j = await callScript(target, JSON.stringify({ secret, sheetId: id, gid, action: 'values' }));
        if (j && Array.isArray(j.values)) rows = j.values.map(r => r.map(c => String(c ?? ''))); else if (j && j.error) scriptErr = j.error; }
      catch (e) { scriptErr = e.message; }
    }
    // 2) Public CSV export (sheet shared "Anyone with the link can view")
    if (!rows) {
      const r = await fetch(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid || '0'}`, { redirect: 'follow' });
      const text = await r.text();
      if (!r.ok || /^\s*<(!doctype|html)/i.test(text)) {
        if (scriptErr && /values|unknown action/i.test(scriptErr)) throw err(502, 'Update the Apps Script: paste the latest Code.gs, then Deploy → Manage deployments → Edit → New version → Deploy.');
        throw err(403, scriptErr ? 'Can’t read the sheet: ' + scriptErr : 'Can’t read the sheet. Set up the Apps Script (SHEETS_WRITE_URL / SHEETS_WRITE_SECRET), or in Google Sheets: Share → General access → Anyone with the link can view.');
      }
      rows = parseCSV(text);
    }
    const isCert = c => /^cert number/i.test(String(c).trim());
    let hi = rows.findIndex(rw => rw.some(isCert) && rw.some(c => /^comp$/i.test(String(c).trim())));
    if (hi < 0) hi = rows.findIndex(rw => rw.some(isCert));
    if (hi < 0) throw err(422, 'No "Cert Number" header found on that tab');
    const H = rows[hi].map(c => String(c).trim());
    // one block per value bucket: Cert Number N, then Description, CL Last Sale Date, CL Confidence, CL EV, Comp ... AC Comp
    const blocks = H.map((h, i) => /^cert number/i.test(h) ? i : -1).filter(i => i >= 0).map(ci => {
      const find = re => { for (let j = ci + 1; j < Math.min(H.length, ci + 25); j++) { if (/^cert number/i.test(H[j])) break; if (re.test(H[j])) return j; } return -1; };
      // the block's own bucket ("$500+", "$100-$499", "$10-$99") is written in the rows above its header
      let bucket = null;
      for (let up = 1; up <= 4 && !bucket && hi - up >= 0; up++) for (let k = Math.max(0, ci - 3); k <= ci + 2 && !bucket; k++) {
        const v = String((rows[hi - up] || [])[k] || '').replace(/\s+/g, '');
        if (/\$?500\+?/.test(v) && !/\$?100/.test(v)) bucket = 'hi'; else if (/\$?100.*499/.test(v)) bucket = 'mid'; else if (/\$?10\b.*99|\$10-\$99/.test(v)) bucket = 'low';
      }
      let pass = -1; for (let k = ci - 1; k >= Math.max(0, ci - 4); k--) if (/^pass(ed)?$/i.test(H[k])) { pass = k; break; }
      return { ci, grader: ci - 1, comp: find(/^comp$/i), ac: find(/^ac comp$/i), ev: find(/^cl ev/i), date: find(/last sale/i), conf: find(/confidence/i), desc: find(/^desc/i), sport: find(/^(sport|category|tcg)\b/i), cost: find(/^(purchase (cost|price)|buy (cost|price)|cost|price paid)$/i), grade: find(/^grade$/i), bucket, pass };
    });
    const out = [];
    for (const rw of rows.slice(hi + 1)) for (const b of blocks) {
      const cert = String(rw[b.ci] || '').replace(/\D/g, '');
      if (cert.length < 6) continue;
      out.push({ cert, grader: String(rw[b.grader] || '').trim().toLowerCase(), comp: b.comp >= 0 ? money(rw[b.comp]) : null,
        acComp: b.ac >= 0 ? money(rw[b.ac]) : null, clEv: b.ev >= 0 ? money(rw[b.ev]) : null,
        lastSale: b.date >= 0 ? String(rw[b.date] || '').trim() || null : null, confidence: b.conf >= 0 ? money(rw[b.conf]) : null, desc: b.desc >= 0 ? String(rw[b.desc] || '').trim().slice(0, 140) : '', sport: b.sport >= 0 ? String(rw[b.sport] || '').trim().slice(0, 40) : '', bucket: b.bucket, cost: b.cost >= 0 ? money(rw[b.cost]) : null, grade: b.grade >= 0 ? String(rw[b.grade] || '').trim().slice(0, 12) : '', pass: b.pass >= 0 && /^(true|yes|x|✓|☑)$/i.test(String(rw[b.pass] || '').trim()) });
    }
    // Purchase cost: the "Grand Total" row under the "SUM of Purchase Cost" column (TCG sheet → CC18, Sports sheet → CF18).
    // Falls back to SHEET_COST_CELL (default CC18) when those labels aren't found.
    let purchaseCost = null, costAt = null;
    const colName = c => { let s = '', n = c + 1; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
    for (let r = 0; r < Math.min(rows.length, 200) && purchaseCost == null; r++) {
      const ci = rows[r].findIndex(c => /^sum of purchase/i.test(String(c).trim()));
      if (ci < 0) continue;
      for (let r2 = r + 1; r2 < Math.min(rows.length, r + 40); r2++) {
        if (rows[r2].some(c => /^grand total$/i.test(String(c).trim()))) { purchaseCost = money(rows[r2][ci]); costAt = colName(ci) + (r2 + 1); break; }
      }
    }
    const cm = String(process.env.SHEET_COST_CELL || 'CC18').toUpperCase().match(/^([A-Z]+)(\d+)$/);
    if (purchaseCost == null && cm) { const col = [...cm[1]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1; const rw = rows[+cm[2] - 1]; if (rw) { purchaseCost = money(rw[col]); costAt = cm[0]; } }
    // Operations table: "SUM of Total Comp Value" / "SUM of Purchase Cost" per bucket → each rejected card's purchase cost = comp × (cost ÷ comp) of its bucket
    const buckets = {};
    for (let r = 0; r < Math.min(rows.length, 200); r++) {
      const cc = rows[r].findIndex(c => /^sum of total comp/i.test(String(c).trim())), pc = rows[r].findIndex(c => /^sum of purchase/i.test(String(c).trim()));
      if (cc < 0 || pc < 0) continue;
      for (let r2 = r + 1; r2 < Math.min(rows.length, r + 12); r2++) {
        const lab = rows[r2].slice(Math.max(0, Math.min(cc, pc) - 4), Math.min(cc, pc)).map(c => String(c).replace(/\s+/g, '')).join('|'); // only the Comp Bucket / Type cells next to the table
        if (/grandtotal/i.test(lab)) break;
        const k = /\$?500\+/.test(lab) ? 'hi' : /\$?100-\$?499/.test(lab) ? 'mid' : /\$?10-\$?99/.test(lab) ? 'low' : null;
        if (k) buckets[k] = { comp: money(rows[r2][cc]) || 0, cost: money(rows[r2][pc]) || 0 };
      }
      break;
    }
    const result = { sheetId: id, gid, url, found, count: out.length, rows: out, purchaseCost, costCell: costAt, buckets };
    if (poN && !req.query.url) await sql`INSERT INTO acv_kv (key, data, updated_at) VALUES (${'ivsheet7:' + poN}, ${JSON.stringify(result)}::jsonb, now()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`.catch(() => {});
    return send(res, 200, result);
  } catch (e) { return fail(res, e); }
};
