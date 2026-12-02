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
  // Speed: read only the header rows and each block's Cert + Description columns, then write each run of rows once.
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
  var first = H + 2, n = Math.max(lastRow - first + 1, 1);
  // Cert + Description columns only (2 narrow reads per block)
  blocks.forEach(function (b) {
    b.certs = sh.getRange(first, b.cert + 1, n, 1).getValues().map(function (x) { return certOf(x[0]); });
    b.descs = b.desc >= 0 ? sh.getRange(first, b.desc + 1, n, 1).getValues().map(function (x) { return String(x[0] || '').trim(); }) : [];
    b.rows = {}; b.next = 0;
  });
  var where = {};
  blocks.forEach(function (b) { b.certs.forEach(function (c, i) { if (c) where[c] = { i: i, b: b }; }); });
  var updated = 0, added = 0, skipped = [];
  cards.forEach(function (card) {
    var cert = certOf(card.cert); if (!cert) return;
    var hit = where[cert], i, b, isNew = false;
    if (hit) { i = hit.i; b = hit.b; updated++; }
    else {
      var v = Number(card.clEv) || 0; var bk = bucket === '500' || bucket === '100' ? bucket : bucket === '1' || bucket === '10' ? '10' : (v >= 500 ? '500' : v >= 100 ? '100' : '10'); b = bucketBlock[bk];
      i = -1; for (var k = b.next; k < b.certs.length + 50000; k++) { if (!b.certs[k] && !b.descs[k] && !b.rows[k]) { i = k; break; } }
      if (i < 0) { skipped.push(cert); return; }
      b.next = i + 1; b.certs[i] = cert; where[cert] = { i: i, b: b }; isNew = true; added++;
    }
    var f = b.rows[i] || (b.rows[i] = {});
    if (isNew) { f[b.grader] = String(card.grader || '').toLowerCase(); f[b.cert] = cert; }
    f[b.desc] = card.desc; f[b.date] = card.lastSale; f[b.conf] = card.confidence; f[b.ev] = card.clEv;
    if (includeComp) f[b.comp] = card.comp;
  });
  // Write: one read (values + formulas) and one write per run of consecutive rows in each block.
  blocks.forEach(function (b) {
    var rows = Object.keys(b.rows).map(Number).sort(function (x, y) { return x - y; });
    for (var s = 0; s < rows.length;) {
      var e = s; while (e + 1 < rows.length && rows[e + 1] === rows[e] + 1) e++;
      var r0 = rows[s], cnt = rows[e] - r0 + 1, w = b.c1 - b.c0 + 1;
      var rg = sh.getRange(first + r0, b.c0 + 1, cnt, w), vals = rg.getValues(), fx = rg.getFormulas();
      for (var q = 0; q < cnt; q++) {
        var f = b.rows[r0 + q] || {};
        for (var j = 0; j < w; j++) {
          var col = b.c0 + j, nv = f[col];
          if (nv !== undefined && nv !== null && nv !== '' && col >= 0) vals[q][j] = nv; else if (fx[q][j]) vals[q][j] = fx[q][j];
        }
      }
      rg.setValues(vals);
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
