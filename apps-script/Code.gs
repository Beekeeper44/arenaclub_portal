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
 * Every write ADDS new rows right after the last filled row of that block (fast: 1–2 narrow reads, one write per column group).
 * The browser can call this directly with a 30-minute signed pass from the site (sig/exp), so the secret never leaves Vercel.
 */
function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents || '{}');
    var secret = String(PropertiesService.getScriptProperties().getProperty('SECRET') || '').trim().replace(/^["']|["']$/g, '');
    if (!secret) return out_({ error: 'Not allowed: the SECRET script property is not set' });
    if (!okAuth_(body, secret)) return out_({ error: 'Not allowed: secret does not match' });
    var ss = SpreadsheetApp.openById(body.sheetId);
    var sh = ss.getSheets().filter(function (s) { return String(s.getSheetId()) === String(body.gid); })[0] || ss.getSheets()[0];
    if (body.action === 'values') return out_({ values: values_(sh), tab: sh.getName() });
    // the same write id is only applied once (safe to retry)
    var cache = CacheService.getScriptCache(), wid = body.wid ? 'w:' + String(body.wid).slice(0, 80) : '';
    if (wid) { var seen = cache.get(wid); if (seen) return out_(JSON.parse(seen)); }
    var lock = LockService.getScriptLock(); lock.waitLock(20000);
    try { var res = write_(sh, body.cards || [], !!body.includeComp, String(body.bucket || '')); if (wid && res.ok) cache.put(wid, JSON.stringify(res), 600); return out_(res); } finally { lock.releaseLock(); }
  } catch (err) { return out_({ error: String(err && err.message || err) }); }
}

function okAuth_(body, secret) {
  if (body.secret) return String(body.secret).trim() === secret;
  var exp = Number(body.exp) || 0; if (!body.sig || exp < Date.now() || exp > Date.now() + 3600000) return false;
  var mac = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(String(body.sheetId) + '|' + exp, secret)).replace(/=+$/, '');
  return mac === String(body.sig);
}

function write_(sh, cards, includeComp, bucket) {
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
    blocks.push({ grader: ci - 1, cert: ci, desc: find(/^description/i), date: find(/last sale/i), conf: find(/confidence/i), ev: find(/^cl ev/i), comp: find(/^comp$/i), list: [] });
  });
  var pick = { '500': blocks[0], '100': blocks[1] || blocks[0], '10': blocks[2] || blocks[1] || blocks[0] };
  var certOf = function (v) { return String(v || '').replace(/\D/g, ''); };
  cards.forEach(function (card) {
    var cert = certOf(card.cert); if (!cert) return;
    var v = Number(card.clEv) || 0;
    var bk = bucket === '500' || bucket === '100' ? bucket : bucket === '1' || bucket === '10' ? '10' : (v >= 500 ? '500' : v >= 100 ? '100' : '10');
    pick[bk].list.push(card);
  });
  var first = H + 2, added = 0;
  blocks.forEach(function (b) {
    if (!b.list.length) return;
    // next free row = just after the last filled Cert / Description cell in this block
    var n = Math.max(lastRow - first + 1, 1), cols = [b.cert].concat(b.desc >= 0 ? [b.desc] : []), last = -1;
    cols.forEach(function (c) { var v = sh.getRange(first, c + 1, n, 1).getValues(); for (var k = v.length - 1; k > last; k--) { if (String(v[k][0]).trim() !== '') { last = k; break; } } });
    var start = first + last + 1;
    var fields = [[b.grader, function (c) { return String(c.grader || '').toLowerCase(); }], [b.cert, function (c) { return certOf(c.cert); }],
      [b.desc, function (c) { return c.desc || ''; }], [b.date, function (c) { return c.lastSale || ''; }], [b.conf, function (c) { return c.confidence === undefined ? '' : c.confidence; }],
      [b.ev, function (c) { return c.clEv === undefined ? '' : c.clEv; }]].concat(includeComp ? [[b.comp, function (c) { return c.comp === undefined ? '' : c.comp; }]] : [])
      .filter(function (f) { return f[0] >= 0; }).sort(function (x, y) { return x[0] - y[0]; });
    // one setValues per run of side-by-side columns (formula columns in between are never touched)
    for (var s = 0; s < fields.length;) {
      var e = s; while (e + 1 < fields.length && fields[e + 1][0] === fields[e][0] + 1) e++;
      var seg = fields.slice(s, e + 1);
      sh.getRange(start, seg[0][0] + 1, b.list.length, seg.length).setValues(b.list.map(function (c) { return seg.map(function (f) { return f[1](c); }); }));
      s = e + 1;
    }
    added += b.list.length;
  });
  return { ok: true, updated: 0, added: added, skipped: [], tab: sh.getName() };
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
