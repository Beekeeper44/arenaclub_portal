/**
 * Arena Club Vendors → PO buying sheet writer (TCG Template V7.7 layout).
 * Deploy once: Extensions/script.google.com → New project → paste this file →
 *   Project Settings → Script properties → add SECRET = (any long random text, same as Vercel's SHEETS_WRITE_SECRET)
 *   Deploy → New deployment → Web app → Execute as: Me · Who has access: Anyone → Deploy → copy the /exec URL
 *   into Vercel as SHEETS_WRITE_URL.
 * It writes as you, so it can update every PO sheet you can edit. No per-sheet sharing needed.
 * Only header-matched cells are written (Grading Company, Cert Number, Description, CL Last Sale Date,
 * CL Confidence, CL EV, Comp). Formula columns are never touched.
 * bucket ('500' | '100' | '1') sends new rows to that block: $500+ → E/F, $100–$499 → AA/AB, $1–$99 → AW/AX.
 */
function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents || '{}');
    var secret = String(PropertiesService.getScriptProperties().getProperty('SECRET') || '').trim().replace(/^["']|["']$/g, '');
    if (!secret) return out_({ error: 'Not allowed: the SECRET script property is not set' });
    if (String(body.secret || '').trim() !== secret) return out_({ error: 'Not allowed: secret does not match' });
    var ss = SpreadsheetApp.openById(body.sheetId);
    var sh = ss.getSheets().filter(function (s) { return String(s.getSheetId()) === String(body.gid); })[0] || ss.getSheets()[0];
    if (body.action === 'values') return out_({ values: values_(sh), tab: sh.getName() });
    var lock = LockService.getScriptLock(); lock.waitLock(20000);
    try { return out_(write_(sh, body.cards || [], !!body.includeComp, String(body.bucket || ''))); } finally { lock.releaseLock(); }
  } catch (err) { return out_({ error: String(err && err.message || err) }); }
}

function write_(sh, cards, includeComp, bucket) {
  // Read only the columns the blocks use (fast), find the header row and the three blocks.
  var lastRow = Math.max(sh.getLastRow(), 3), lastCol = Math.min(sh.getLastColumn(), 120);
  var top = sh.getRange(1, 1, Math.min(30, lastRow), lastCol).getValues();
  var H = -1;
  for (var r = 0; r < top.length; r++) {
    var row = top[r].map(function (c) { return String(c).trim(); });
    if (row.some(function (c) { return /^cert number/i.test(c); }) && row.some(function (c) { return /^comp$/i.test(c); })) { H = r; break; }
  }
  if (H < 0) return { error: 'No "Cert Number" / "Comp" header row on this tab' };
  var head = top[H].map(function (c) { return String(c).trim(); });
  var blocks = [];
  head.forEach(function (h, ci) {
    if (!/^cert number/i.test(h)) return;
    var find = function (re) { for (var j = ci + 1; j < Math.min(head.length, ci + 25); j++) { if (/^cert number/i.test(head[j])) break; if (re.test(head[j])) return j; } return -1; };
    var b = { grader: ci - 1, cert: ci, desc: find(/^description/i), date: find(/last sale/i), conf: find(/confidence/i), ev: find(/^cl ev/i), comp: find(/^comp$/i) };
    b.c0 = Math.max(0, b.grader); b.c1 = Math.max(b.cert, b.desc, b.date, b.conf, b.ev, includeComp ? b.comp : -1);
    blocks.push(b);
  });
  var bucketBlock = { '500': blocks[0], '100': blocks[1] || blocks[0], '10': blocks[2] || blocks[1] || blocks[0] };
  var certOf = function (v) { return String(v || '').replace(/\D/g, ''); };
  // One read per block: values + formulas for its columns, below the header.
  var n = lastRow - (H + 1) + 1, first = H + 2; // sheet row of the first data row
  blocks.forEach(function (b) { var rg = sh.getRange(first, b.c0 + 1, Math.max(n, 1), b.c1 - b.c0 + 1); b.vals = rg.getValues(); b.fx = rg.getFormulas(); b.touched = {}; });
  var where = {};
  blocks.forEach(function (b) { for (var i = 0; i < b.vals.length; i++) { var c = certOf(b.vals[i][b.cert - b.c0]); if (c) where[c] = { i: i, b: b }; } });
  var updated = 0, added = 0, skipped = [];
  var set = function (b, i, col, v) { if (col < 0 || v === undefined || v === null || v === '') return; while (b.vals.length <= i) { b.vals.push(new Array(b.c1 - b.c0 + 1).fill('')); b.fx.push(new Array(b.c1 - b.c0 + 1).fill('')); } b.vals[i][col - b.c0] = v; b.fx[i][col - b.c0] = ''; b.touched[i] = 1; };
  cards.forEach(function (card) {
    var cert = certOf(card.cert); if (!cert) return;
    var hit = where[cert], i, b;
    if (hit) { i = hit.i; b = hit.b; updated++; }
    else {
      var v = Number(card.clEv) || 0; var bk = bucket === '500' || bucket === '100' ? bucket : bucket === '1' || bucket === '10' ? '10' : (v >= 500 ? '500' : v >= 100 ? '100' : '10'); b = bucketBlock[bk];
      i = -1;
      for (var k = 0; k < b.vals.length + 50000; k++) {
        var rw = b.vals[k];
        if (!rw || (!certOf(rw[b.cert - b.c0]) && !String(rw[b.desc - b.c0] || '').trim() && !b.touched[k])) { i = k; break; }
      }
      if (i < 0) { skipped.push(cert); return; }
      set(b, i, b.grader, String(card.grader || '').toLowerCase()); set(b, i, b.cert, cert); where[cert] = { i: i, b: b }; added++;
    }
    set(b, i, b.desc, card.desc); set(b, i, b.date, card.lastSale); set(b, i, b.conf, card.confidence); set(b, i, b.ev, card.clEv);
    if (includeComp) set(b, i, b.comp, card.comp);
  });
  // One write per block: the touched rows only, keeping any formulas that were in those cells.
  blocks.forEach(function (b) {
    var rows = Object.keys(b.touched).map(Number).sort(function (x, y) { return x - y; }); if (!rows.length) return;
    // consecutive touched rows are written together; rows in between are left alone
    for (var s = 0; s < rows.length;) {
      var e = s; while (e + 1 < rows.length && rows[e + 1] === rows[e] + 1) e++;
      var out = []; for (var i = rows[s]; i <= rows[e]; i++) out.push(b.vals[i].map(function (v, j) { return b.fx[i][j] ? b.fx[i][j] : v; }));
      sh.getRange(first + rows[s], b.c0 + 1, out.length, out[0].length).setValues(out);
      s = e + 1;
    }
  });
  return { ok: true, updated: updated, added: added, skipped: skipped, tab: sh.getName() };
}

// The tab's shown values: the first 60 rows (headers, totals) plus every row that has a cert-like number.
function values_(sh) {
  var v = sh.getDataRange().getDisplayValues(), out = [];
  for (var r = 0; r < v.length; r++) {
    if (r < 60 || v[r].some(function (c) { return /^\s*\d{6,}\s*$/.test(c); })) out.push(v[r]);
  }
  return out;
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// Open the /exec URL in a browser to check the deployment is live.
function doGet() { return out_({ ok: true, app: "ACV Sheet Writer", secretSet: !!PropertiesService.getScriptProperties().getProperty("SECRET") }); }
