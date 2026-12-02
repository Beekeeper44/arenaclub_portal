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
  var data = sh.getDataRange().getValues();
  var H = -1;
  for (var r = 0; r < Math.min(data.length, 30); r++) {
    var row = data[r].map(function (c) { return String(c).trim(); });
    if (row.some(function (c) { return /^cert number/i.test(c); }) && row.some(function (c) { return /^comp$/i.test(c); })) { H = r; break; }
  }
  if (H < 0) return { error: 'No "Cert Number" / "Comp" header row on this tab' };
  var head = data[H].map(function (c) { return String(c).trim(); });
  var blocks = [];
  head.forEach(function (h, ci) {
    if (!/^cert number/i.test(h)) return;
    var find = function (re) { for (var j = ci + 1; j < Math.min(head.length, ci + 25); j++) { if (/^cert number/i.test(head[j])) break; if (re.test(head[j])) return j; } return -1; };
    blocks.push({ grader: ci - 1, cert: ci, desc: find(/^description/i), date: find(/last sale/i), conf: find(/confidence/i), ev: find(/^cl ev/i), comp: find(/^comp$/i) });
  });
  var bucketBlock = { '500': blocks[0], '100': blocks[1] || blocks[0], '10': blocks[2] || blocks[1] || blocks[0] };
  var certOf = function (v) { return String(v || '').replace(/\D/g, ''); };
  var where = {};
  for (var r2 = H + 1; r2 < data.length; r2++) blocks.forEach(function (b, bi) { var c = certOf(data[r2][b.cert]); if (c) where[c] = { r: r2, b: b }; });
  var used = {}, updated = 0, added = 0, skipped = [];
  var put = function (r, c, v) { if (c >= 0 && v !== undefined && v !== null && v !== '') sh.getRange(r + 1, c + 1).setValue(v); };
  cards.forEach(function (card) {
    var cert = certOf(card.cert); if (!cert) return;
    var hit = where[cert], r, b;
    if (hit) { r = hit.r; b = hit.b; updated++; }
    else {
      var v = Number(card.clEv) || 0; var bk = bucket === '500' || bucket === '100' ? bucket : bucket === '1' || bucket === '10' ? '10' : (v >= 500 ? '500' : v >= 100 ? '100' : '10'); b = bucketBlock[bk];
      r = -1;
      for (var k = H + 1; k < Math.max(data.length, H + 2000); k++) {
        var key = b.cert + ':' + k;
        var rowv = data[k] || [];
        if (!used[key] && !certOf(rowv[b.cert]) && !String(rowv[b.desc] || '').trim()) { r = k; used[key] = 1; break; }
      }
      if (r < 0) { skipped.push(cert); return; }
      put(r, b.grader, String(card.grader || '').toLowerCase()); put(r, b.cert, cert); added++;
    }
    put(r, b.desc, card.desc);
    put(r, b.date, card.lastSale);
    put(r, b.conf, card.confidence);
    put(r, b.ev, card.clEv);
    if (includeComp) put(r, b.comp, card.comp);
  });
  SpreadsheetApp.flush();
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
