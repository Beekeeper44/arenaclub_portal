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
 * action 'opscost' fills the Order List's Cost column (E) with the PO's purchase cost.
 * action 'opsfind' returns the buying-sheet link in column H for a PO number (Item Verify).
 * action 'opsaccept' does opslink + opscost in one call (used when Buying accepts).
 * action 'opslink' puts the PO's sheet link (named after the file) in the Order List's Sheet column (H).
 * action 'opsdate' writes Date Rcv'd (L) / Date Proc (M) on the Operations Order List row whose column B is the PO number.
 * action 'opssheetcost' writes the Order List's "Sheet Cost" (F, dark gray) after rejects, reds "$ Diff" (G), fills an empty "Cost" (E).
 * action 'pocost' writes OG COST (CB21 label / CC21 $) and PRICE DIFF (CB22 label / CC22 $) on the PO's sheet after rejects,
 *   ticks the Pass checkbox (red row) of every rejected cert in its bucket block, and rewrites the PO sheet's "Issues" tab.
 * action 'log' adds a row (time, PO, event, who) to an "ACV Log" tab — step changes and packages received.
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
    if (body.action === 'values') {
      // no tab in the link (e.g. from a sheet chip): use the first tab that has a "Cert Number" header
      sh = certTab_(ss, body.gid) || sh;
      return out_({ values: values_(sh), tab: sh.getName() });
    }
    if (body.action === 'opsfind') return out_(opsfind_(sh, body));
    if (body.action === 'opsload') { // Item Verify in one call: find the PO's sheet on the Order List, then read it
      var f = opsfind_(sh, body); if (f.error) return out_(f);
      var tid = (String(f.url).match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || [])[1]; if (!tid) return out_({ error: 'Column H for PO ' + body.po + ' is not a Google Sheet link', row: f.row });
      var tss = SpreadsheetApp.openById(tid), tg = (String(f.url).match(/[#?&]gid=(\d+)/) || [])[1] || '';
      var tsh = certTab_(tss, tg) || tss.getSheets()[0];
      f.values = values_(tsh); f.tab = tsh.getName(); return out_(f);
    }
    if (body.action === 'log') return out_(log_(ss, body.row || {}));
    if (body.action === 'opssheetcost') return out_(opssheetcost_(sh, body)); // one row, no script lock, so it runs alongside the PO sheet write
    if (body.action === 'pocost') { var lk5 = LockService.getScriptLock(); lk5.waitLock(20000); try { return out_(pocost_(certTab_(ss, body.gid) || sh, body, ss)); } finally { lk5.releaseLock(); } }
    if (body.action === 'opslink') { var lk2 = LockService.getScriptLock(); lk2.waitLock(20000); try { return out_(opslink_(sh, body)); } finally { lk2.releaseLock(); } }
    if (body.action === 'opsaccept') { var lk4 = LockService.getScriptLock(); lk4.waitLock(20000); try { return out_(opsaccept_(sh, body)); } finally { lk4.releaseLock(); } }
    if (body.action === 'opscost') { var lk3 = LockService.getScriptLock(); lk3.waitLock(20000); try { return out_(opscost_(sh, body)); } finally { lk3.releaseLock(); } }
    if (body.action === 'opsdate') { var lk = LockService.getScriptLock(); lk.waitLock(20000); try { return out_(opsdate_(sh, body)); } finally { lk.releaseLock(); } }
    if (body.action) return out_({ error: 'unknown action ' + body.action });
    // the same write id is only applied once (safe to retry)
    var cache = CacheService.getScriptCache(), wid = body.wid ? 'w:' + String(body.wid).slice(0, 80) : '';
    if (wid) { var seen = cache.get(wid); if (seen) return out_(JSON.parse(seen)); }
    var lock = LockService.getScriptLock(); lock.waitLock(20000);
    try { var res = write_(sh, body.cards || [], !!body.includeComp, String(body.bucket || ''), String(body.by || '')); if (wid && res.ok) cache.put(wid, JSON.stringify(res), 600); return out_(res); } finally { lock.releaseLock(); }
  } catch (err) { return out_({ error: String(err && err.message || err) }); }
}

function okAuth_(body, secret) {
  if (body.secret) return String(body.secret).trim() === secret;
  var exp = Number(body.exp) || 0; if (!body.sig || exp < Date.now() || exp > Date.now() + 3600000) return false;
  var mac = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(String(body.sheetId) + '|' + exp, secret)).replace(/=+$/, '');
  return mac === String(body.sig);
}

function write_(sh, cards, includeComp, bucket, by) {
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
    // who added these rows (edit history shows the script's account, so the note names the real person)
    if (by) { var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'MMM d, h:mm a');
      sh.getRange(start, b.cert + 1, b.list.length, 1).setNotes(b.list.map(function () { return ['Added by ' + by + ' via AC Vendors · ' + stamp]; })); }
    added += b.list.length;
  });
  return { ok: true, updated: 0, added: added, skipped: [], tab: sh.getName() };
}

// The tab's shown values: the first 60 rows (headers, totals) plus every row that has a cert-like number.
function values_(sh) {
  // Display values, except dollar cells: those send the real number, so a Pay of $58.50 shown as "$59" is read as 58.5
  // (the sheet's whole-dollar format is only how it looks; totals and per-card costs need the cents).
  var rg = sh.getDataRange(), v = rg.getDisplayValues(), raw = rg.getValues(), out = [];
  for (var r = 0; r < v.length; r++) {
    if (!(r < 60 || v[r].some(function (c) { return /^\s*\d{6,}\s*$/.test(c); }))) continue;
    var row = v[r].slice();
    for (var c = 0; c < row.length; c++) {
      var x = raw[r][c];
      if (typeof x === 'number' && isFinite(x) && /^\s*[-(]?\s*\$/.test(row[c])) row[c] = (x < 0 ? '-' : '') + '$' + String(Math.round(Math.abs(x) * 10000) / 10000);
    }
    out.push(row);
  }
  return out;
}

// Operations Order List: find the PO number in column B, then fill "Date Rcv'd" (L) or "Date Proc" (M) with the date (m/d/yy).
// Leaves a cell that already has a date alone unless overwrite is true.
function opsdate_(sh, b) {
  var po = String(b.po || '').replace(/\D/g, ''); if (!po) return { error: 'No PO number' };
  var lastRow = sh.getLastRow(), lastCol = Math.min(sh.getLastColumn(), 80);
  var head = sh.getRange(1, 1, Math.min(5, lastRow), lastCol).getDisplayValues();
  var re = b.field === 'proc' ? /date\s*proc/i : /date\s*rc?v/i, col = -1;
  for (var r = 0; r < head.length && col < 0; r++) for (var c = 0; c < head[r].length; c++) if (re.test(String(head[r][c]).replace(/\s+/g, ' '))) { col = c + 1; break; }
  if (col < 0) col = b.field === 'proc' ? 13 : 12;              // M / L
  var poCol = Number(b.poCol) || 2;                              // B
  var nums = sh.getRange(1, poCol, lastRow, 1).getValues(), row = -1;
  for (var i = 0; i < nums.length; i++) if (String(nums[i][0]).trim() === po) { row = i + 1; break; }
  if (row < 0) return { error: 'PO ' + po + ' is not in column ' + String.fromCharCode(64 + poCol) + ' of ' + sh.getName() };
  var cell = sh.getRange(row, col);
  if (cell.getDisplayValue() !== '' && !b.overwrite) return { ok: true, skipped: true, row: row, col: col, value: cell.getDisplayValue(), tab: sh.getName() };
  var d = b.date || {}; cell.setValue(new Date(Number(d.y), Number(d.m) - 1, Number(d.d))).setNumberFormat('m/d/yy');
  return { ok: true, row: row, col: col, value: cell.getDisplayValue(), tab: sh.getName() };
}

// Operations Order List: put the PO's own Google Sheet in the "Sheet" column (H) as a link named after that file.
function opslink_(sh, b) {
  var po = String(b.po || '').replace(/\D/g, ''), url = String(b.url || '');
  var id = (url.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/) || [])[1];
  if (!po || !id) return { error: 'Need a PO number and a Google Sheet link' };
  var lastRow = sh.getLastRow(), lastCol = Math.min(sh.getLastColumn(), 80);
  var head = sh.getRange(1, 1, Math.min(5, lastRow), lastCol).getDisplayValues(), col = -1;
  for (var r = 0; r < head.length && col < 0; r++) for (var c = 0; c < head[r].length; c++) if (/^sheet$/i.test(String(head[r][c]).trim())) { col = c + 1; break; }
  if (col < 0) col = 8;                                          // H
  var row = b._row || poRow_(sh, po, b.poCol, lastRow);
  if (row < 0) return { error: 'PO ' + po + ' is not in column B of ' + sh.getName() };
  var cell = sh.getRange(row, col), now = cell.getRichTextValue(), had = now && now.getLinkUrl() || '';
  if (cell.getDisplayValue() !== '' && !b.overwrite && had.indexOf(id) < 0) return { ok: true, skipped: true, value: cell.getDisplayValue(), tab: sh.getName() };
  var title = String(b.title || '');
  // A file smart chip (green Sheets icon + file name), like the rows typed by hand. Falls back to a plain link.
  // (The chip shows the file name itself, so the PO sheet is only opened for its name when the chip can't be made.)
  if (chip_(sh, row, col, url)) return { ok: true, chip: true, row: row, col: col, value: title || ('PO ' + po), tab: sh.getName() };
  try { title = SpreadsheetApp.openById(id).getName(); } catch (e) {}
  if (!title) title = 'PO ' + po;
  cell.setRichTextValue(SpreadsheetApp.newRichTextValue().setText(title).setLinkUrl(url).build());
  return { ok: true, chip: false, row: row, col: col, value: title, tab: sh.getName() };
}

function poRow_(sh, po, poCol, lastRow) {
  var nums = sh.getRange(1, Number(poCol) || 2, lastRow || sh.getLastRow(), 1).getValues();
  for (var i = 0; i < nums.length; i++) if (String(nums[i][0]).trim() === po) return i + 1;
  return -1;
}

// Buying accepted: the sheet link (H) and the purchase cost (E) in one call, one lookup of the PO row.
function opsaccept_(sh, b) {
  var po = String(b.po || '').replace(/\D/g, '');
  if (!po) return { error: 'Need a PO number' };
  var row = poRow_(sh, po, b.poCol);
  if (row < 0) return { error: 'PO ' + po + ' is not in column B of ' + sh.getName() };
  var o = { _row: row }; for (var k in b) o[k] = b[k]; o._row = row;
  var link = b.url ? opslink_(sh, o) : null, cost = (b.cost != null && Number(b.cost) > 0) ? opscost_(sh, o) : null;
  return { ok: true, row: row, link: link, cost: cost, tab: sh.getName() };
}

// The tab named in the link, else the first tab with a "Cert Number" header.
function certTab_(ss, gid) {
  var all = ss.getSheets(), byId = all.filter(function (s) { return gid !== '' && gid != null && String(s.getSheetId()) === String(gid); })[0];
  if (byId) return byId;
  for (var i = 0; i < all.length; i++) { var f = all[i].createTextFinder('^\\s*cert number').useRegularExpression(true).matchCase(false).findNext(); if (f && f.getRow() <= 40) return all[i]; }
  return null;
}

// Item Verify: find the PO in column B of the Order List and return the buying-sheet link in column H
// (a typed link, a hyperlink, or a Drive smart chip).
function opsfind_(sh, b) {
  var po = String(b.po || '').replace(/\D/g, ''); if (!po) return { error: 'No PO number' };
  var row = poRow_(sh, po, b.poCol); if (row < 0) return { error: 'PO ' + po + ' is not in column B of ' + sh.getName() };
  var col = Number(b.linkCol) || 8, cell = sh.getRange(row, col), url = '';
  try { var rt = cell.getRichTextValue(); if (rt) { url = rt.getLinkUrl() || ''; if (!url) rt.getRuns().forEach(function (x) { if (!url && x.getLinkUrl()) url = x.getLinkUrl(); }); } } catch (e) {}
  if (!url) { var f = cell.getFormula(); var m = /HYPERLINK\("([^"]+)"/i.exec(f || ''); if (m) url = m[1]; }
  if (!url) { var v = cell.getDisplayValue(); if (/docs\.google\.com\/spreadsheets/.test(v)) url = v; }
  if (!url) { // smart chip: read it through the Sheets API
    try {
      var a1 = "'" + sh.getName().replace(/'/g, "''") + "'!" + cell.getA1Notation();
      var r = UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets/' + sh.getParent().getId() + '?ranges=' + encodeURIComponent(a1) + '&fields=sheets.data.rowData.values(hyperlink,chipRuns)', { muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } });
      var j = JSON.parse(r.getContentText()), c = (((((j.sheets || [])[0] || {}).data || [])[0] || {}).rowData || [])[0];
      var vv = c && c.values && c.values[0]; if (vv) { url = vv.hyperlink || ''; (vv.chipRuns || []).forEach(function (x) { var u = x.chip && x.chip.richLinkProperties && x.chip.richLinkProperties.uri; if (!url && u) url = u; }); }
    } catch (e) {}
  }
  var apiErr = '';
  if (!url) { // smart chip the Sheets API couldn't read: the chip shows the file's name, so find that file in Drive
    var name = String(cell.getDisplayValue() || '').trim();
    if (name) {
      try {
        var best = null, it = DriveApp.searchFiles('title = "' + name.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '" and mimeType = "application/vnd.google-apps.spreadsheet" and trashed = false');
        while (it.hasNext()) { var f = it.next(); if (!best || f.getLastUpdated() > best.getLastUpdated()) best = f; }
        if (best) url = best.getUrl();
      } catch (e) { apiErr = String(e && e.message || e); }
    }
  }
  var vals = sh.getRange(row, 1, 1, Math.min(sh.getLastColumn(), 20)).getDisplayValues()[0];
  if (!url && apiErr) return { error: 'PO ' + po + ': couldn\'t open the sheet chip in column H (' + apiErr + ')', row: row };
  return url ? { ok: true, row: row, url: url, vendor: vals[3] || '', tab: sh.getName() } : { error: 'PO ' + po + ' has no sheet link in column H (row ' + row + ')', row: row };
}

// Writes a Drive file chip into one cell through the Sheets API (chipRuns + richLinkProperties).
function chip_(sh, row, col, url) {
  try {
    var ssId = sh.getParent().getId();
    var req = { requests: [{ updateCells: {
      range: { sheetId: sh.getSheetId(), startRowIndex: row - 1, endRowIndex: row, startColumnIndex: col - 1, endColumnIndex: col },
      rows: [{ values: [{ userEnteredValue: { stringValue: '@' }, chipRuns: [{ startIndex: 0, chip: { richLinkProperties: { uri: url } } }] }] }],
      fields: 'userEnteredValue,chipRuns' } }] };
    var r = UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets/' + ssId + ':batchUpdate', {
      method: 'post', contentType: 'application/json', payload: JSON.stringify(req), muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } });
    return r.getResponseCode() === 200;
  } catch (e) { return false; }
}

// Operations Order List: purchase cost in the "Cost" column (E). Fills an empty cell, or one this script filled before
// (marked with a note); never replaces a cost someone typed in.
function opscost_(sh, b) {
  var po = String(b.po || '').replace(/\D/g, ''), cost = Number(b.cost);
  if (!po || !(cost >= 0)) return { error: 'Need a PO number and a cost' };
  var lastRow = sh.getLastRow(), lastCol = Math.min(sh.getLastColumn(), 80);
  var head = sh.getRange(1, 1, Math.min(5, lastRow), lastCol).getDisplayValues(), col = -1;
  for (var r = 0; r < head.length && col < 0; r++) for (var c = 0; c < head[r].length; c++) if (/^cost$/i.test(String(head[r][c]).trim())) { col = c + 1; break; }
  if (col < 0) col = 5;                                          // E
  var row = b._row || poRow_(sh, po, b.poCol, lastRow);
  if (row < 0) return { error: 'PO ' + po + ' is not in column B of ' + sh.getName() };
  var cell = sh.getRange(row, col), mine = /AC Vendors/.test(cell.getNote() || '');
  if (cell.getDisplayValue() !== '' && !mine && !b.overwrite) return { ok: true, skipped: true, value: cell.getDisplayValue(), tab: sh.getName() };
  cell.setValue(cost).setNumberFormat('$#,##0.00').setNote('Purchase cost set by AC Vendors · ' + new Date().toLocaleString());
  return { ok: true, row: row, col: col, value: cell.getDisplayValue(), tab: sh.getName() };
}

// PO buying sheet after rejects:
//  · OG COST = purchase cost before rejects, PRICE DIFF = purchase $ of the rejected cards (CB21/CC21, CB22/CC22)
//  · every rejected cert: tick its "Pass" checkbox in its bucket block and red the row out (unticked again when un-rejected)
function pocost_(sh, b, ss) {
  var c = (b.cells && b.cells.length === 4) ? b.cells : ['CB21', 'CC21', 'CB22', 'CC22'], res = { ok: true, tab: sh.getName() };
  if (b.og != null) {
    sh.getRange(c[0]).setValue('OG COST');
    sh.getRange(c[1]).setValue(Number(b.og) || 0).setNumberFormat('$#,##0.00');
    sh.getRange(c[2]).setValue('PRICE DIFF').setFontColor('#d93025');
    // PRICE DIFF = OG COST − the sheet's own Grand Total, worked out with cents, then rounded to whole dollars (264.70 → 265) of "SUM of Purchase Cost", as a live formula, so it always matches the sheet
    var gt = grandTotal_(sh);
    if (gt) { sh.getRange(c[3]).setFormula('=ROUND(' + c[1] + '-' + gt.a1 + ', 0)').setNumberFormat('$#,##0').setFontColor('#d93025'); SpreadsheetApp.flush();
      res.total = Number(sh.getRange(gt.a1).getValue()) || 0; res.totalCell = gt.a1; res.diff = Number(sh.getRange(c[3]).getValue()) || 0; }
    else { sh.getRange(c[3]).setValue(Math.round(Number(b.diff) || 0)).setNumberFormat('$#,##0').setFontColor('#d93025'); res.diff = Number(b.diff) || 0; }
    res.og = Number(b.og) || 0;
  }
  var on = (b.passOn || []).map(String), off = (b.passOff || []).map(String);
  if (on.length || off.length) res.pass = passMark_(sh, on, off, b.buckets || {});
  if (b.notes) res.notes = bucketNotes_(sh, b.notes);
  if (b.damages && ss) res.damages = damagesTab_(ss, b.damages);
  return res;
}
// The "Grand Total" cell under the "SUM of Purchase Cost" heading (pivot on the PO sheet)
function grandTotal_(sh) {
  var n = Math.min(sh.getLastRow(), 200), w = sh.getLastColumn(); if (!n || !w) return null;
  var v = sh.getRange(1, 1, n, w).getDisplayValues();
  for (var r = 0; r < n; r++) for (var c = 0; c < w; c++) {
    if (!/^sum of purchase/i.test(String(v[r][c]).trim())) continue;
    for (var r2 = r + 1; r2 < n; r2++) if (v[r2].some(function (x) { return /^grand total$/i.test(String(x).trim()); })) return { a1: sh.getRange(r2 + 1, c + 1).getA1Notation() };
  }
  return null;
}
// "Issues" tab on the PO sheet: one row per rejected cert, rewritten from the app's reject list each time it changes
function damagesTab_(ss, rows) {
  var head = ['Cert', 'Bucket', 'Description', 'Comp', 'Sport', 'Rejection', 'Rejection Date', 'Rejected By'], old = ['Cert', 'Description', 'Comp', 'Sport', 'Rejection', 'Rejection Date', 'Rejected By'];
  // never overwrite an "Issues" tab the team keeps by hand: if its header isn't ours, use "Issues (App)"
  var mine = function (sh) { if (!sh) return false; if (sh.getLastRow() === 0) return true; var h = sh.getRange(1, 1, 1, head.length).getDisplayValues()[0]; return h.join('|') === head.join('|') || h.slice(0, old.length).join('|') === old.join('|'); };
  var t = ss.getSheetByName('Issues'), name = 'Issues';
  if (t && !mine(t)) { name = 'Issues (App)'; t = ss.getSheetByName(name); if (t && !mine(t)) return { error: 'Tab "' + name + '" has other columns, not touched' }; }
  if (!t) { SpreadsheetApp.flush(); t = ss.getSheetByName(name); } // look again right before creating, so two writes don't both make it
  var fresh = !t; if (!t) { try { t = ss.insertSheet(name); } catch (e) { t = ss.getSheetByName(name); if (!t) throw e; } }
  // Google names a tab "Issues_conflict…" when two writes create "Issues" at the same moment: remove those copies if they only hold our columns
  ss.getSheets().forEach(function (x) { if (/^Issues_conflict\d+$/.test(x.getName()) && x.getSheetId() !== t.getSheetId()) { try { var h = x.getRange(1, 1, 1, head.length).getDisplayValues()[0].join('|'); if (x.getLastRow() <= 1 || h === head.join('|') || h.indexOf(old.join('|')) === 0) ss.deleteSheet(x); } catch (e) {} } });
  var hadHead = !fresh && t.getRange(1, 1, 1, head.length).getDisplayValues()[0].join('|') === head.join('|');
  t.getRange(1, 1, 1, head.length).setValues([head]).setBackground('#d93025').setFontColor('#ffffff').setFontWeight('bold');
  t.setFrozenRows(1);
  [110, 100, 550, 100, 100, 274, 160, 140].forEach(function (w, i) { if (t.getColumnWidth(i + 1) !== w) t.setColumnWidth(i + 1, w); }); // Description (C) 550 px
  if (!hadHead) { // first time only: centring, row heights
    t.getRange(1, 1, Math.max(t.getMaxRows(), 2), head.length).setHorizontalAlignment('center').setVerticalAlignment('middle');
    t.setRowHeight(1, 28); t.setRowHeights(2, Math.min(Math.max(t.getMaxRows() - 1, 1), 1000), 24);
  }
  var last = t.getLastRow(); if (last > 1) t.getRange(2, 1, last - 1, head.length).clearContent();
  var data = rows.map(function (r) { return [String(r.cert || ''), r.bucket || '', r.desc || '', r.comp == null || r.comp === '' ? '' : Number(r.comp), r.sport || '', r.reason || 'Needs reason', r.date ? new Date(r.date) : '', r.by || '']; });
  if (data.length) {
    t.getRange(2, 1, data.length, 1).setNumberFormat('@');
    t.getRange(2, 1, data.length, head.length).setValues(data);
    t.getRange(2, 4, data.length, 1).setNumberFormat('$#,##0.00');
    t.getRange(2, 7, data.length, 1).setNumberFormat('m/d/yyyy h:mm am/pm');
  }
  return { rows: data.length, tab: name };
}
// Comment on each bucket's "SUM of Total Cards" cell in the Operations table, e.g. "6 DMG, 102 TOTAL, 1 MISSING"
function bucketNotes_(sh, notes) {
  // find the Operations table's "SUM of Total Cards" heading directly (no big read of the sheet)
  var h = sh.createTextFinder('SUM of Total Cards').matchCase(false).findNext(), done = [];
  if (!h) return { set: done, error: 'No "SUM of Total Cards" heading' };
  var r = h.getRow(), tc = h.getColumn(), c0 = Math.max(1, tc - 3), v = sh.getRange(r + 1, c0, 12, tc - c0 + 1).getDisplayValues();
  for (var i = 0; i < v.length; i++) {
    var lab = v[i].slice(0, tc - c0).join('|').replace(/\s+/g, ''); if (/grandtotal/i.test(lab)) break;
    var k = /\$?500\+/.test(lab) ? 'hi' : /\$?100-\$?499/.test(lab) ? 'mid' : /\$?10-\$?99/.test(lab) ? 'low' : null;
    if (k && notes[k] != null) { sh.getRange(r + 1 + i, tc).setNote(String(notes[k]).slice(0, 500)); done.push(k); }
  }
  return { set: done };
}
function passMark_(sh, on, off, bks) {
  var want = {}; on.forEach(function (x) { want[String(x).replace(/\D/g, '')] = true; }); off.forEach(function (x) { var k = String(x).replace(/\D/g, ''); if (!(k in want)) want[k] = false; });
  var out = { ticked: 0, unticked: 0, tabs: [], notFound: [] }, left = Object.keys(want);
  // the PO's cert tab first, then any other tab with a "Cert Number" header
  var tabs = [sh].concat(sh.getParent().getSheets().filter(function (t) { return t.getSheetId() !== sh.getSheetId(); }));
  var keys = Object.keys(want), seen = {};
  out.looked = [];
  for (var i = 0; i < tabs.length; i++) { if (i > 0) { keys = keys.filter(function (k) { return !seen[k]; }); if (!keys.length) break; } var r = passTab_(tabs[i], want, keys, bks); if (r.blocks.length) out.looked.push(tabs[i].getName() + ': ' + r.blocks.join(', ')); if (r.hit) { out.ticked += r.ticked; out.unticked += r.unticked; out.tabs.push(tabs[i].getName() + ' (' + (r.ticked + r.unticked) + ')'); r.found.forEach(function (k) { seen[k] = 1; }); } }
  out.notFound = Object.keys(want).filter(function (k) { return want[k] && !seen[k]; });
  return out;
}
function passTab_(sh, want, keys, bks) {
  var res = { hit: false, ticked: 0, unticked: 0, found: [], blocks: [] };
  var lastR = sh.getLastRow(), lastC = Math.min(sh.getLastColumn(), 260); if (lastR < 2 || lastC < 2) return res;
  var top = sh.getRange(1, 1, Math.min(lastR, 40), lastC).getDisplayValues(), blocks = [];
  // every "Cert Number…" heading is its own block: its Pass column is on the same row, 1–5 columns to the left
  top.forEach(function (R, hr) { R.forEach(function (h, ci) { if (!/^cert\s*(number|#|no)/i.test(String(h).trim())) return;
    var pass = -1, desc = -1;
    for (var k = ci - 1; k >= Math.max(0, ci - 5) && pass < 0; k--) if (/^pass/i.test(String(R[k]).trim())) pass = k;
    for (var k2 = ci - 1; k2 >= Math.max(0, ci - 5) && pass < 0 && hr > 0; k2--) if (/^pass/i.test(String(top[hr - 1][k2]).trim())) pass = k2; // "Pass" one row up
    for (var j = ci + 1; j < Math.min(R.length, ci + 4); j++) if (/^desc/i.test(String(R[j]).trim())) { desc = j; break; }
    // the block's bucket banner ("$500+", "$100-$499", "$10-$99") sits in the rows just above its heading
    var bucket = null;
    for (var up = 1; up <= 4 && !bucket && hr - up >= 0; up++) for (var q = Math.max(0, ci - 3); q <= ci + 2 && !bucket; q++) {
      var v = String((top[hr - up] || [])[q] || '').replace(/\s+/g, '');
      if (/\$?500\+/.test(v)) bucket = 'hi'; else if (/\$?100-\$?499/.test(v)) bucket = 'mid'; else if (/\$?10-\$?99/.test(v)) bucket = 'low';
    }
    blocks.push({ hr: hr, ci: ci, pass: pass, desc: desc, bucket: bucket }); }); });
  if (!blocks.length) return res;
  var set = {}; keys.forEach(function (k) { set[k] = 1; });
  var B = { on: { box: [], pink: [], cert: [], pass: [], desc: [] }, off: { box: [], pink: [], cert: [], pass: [], desc: [] } };
  var colL = function (c) { var s = '', n = c + 1; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
  blocks.forEach(function (bk) {
    res.blocks.push((bk.bucket ? ({ hi: '$500+', mid: '$100-$499', low: '$10-$99' })[bk.bucket] + ' ' : '') + colL(bk.ci) + (bk.hr + 1) + (bk.pass >= 0 ? '/Pass ' + colL(bk.pass) : '/no Pass'));
    if (bk.pass < 0) return;
    var n = lastR - bk.hr - 1; if (n <= 0) return;
    var rg = sh.getRange(bk.hr + 2, bk.ci + 1, n, 1), certs = rg.getDisplayValues(), fx = rg.getFormulas(), pf = sh.getRange(bk.hr + 2, bk.pass + 1, n, 1).getFormulas();
    certs.forEach(function (cv, k) { var key = String(cv[0]).replace(/\D/g, ''); if (!key || !set[key]) return;
      if (bks && bks[key] && bk.bucket && bks[key] !== bk.bucket) return; // look for the cert in its own bucket's block
      if (fx[k][0] || pf[k][0]) return; // a row filled by formula (a view of another tab): leave it
      var row = bk.hr + 2 + k, on1 = want[key], P = colL(bk.pass) + row, C = colL(bk.ci) + row;
      var L = on1 ? B.on : B.off; L.box.push(P); L.pink.push(colL(bk.pass) + row + ':' + C); L.cert.push(C); L.pass.push(P); if (bk.desc >= 0) L.desc.push(colL(bk.desc) + row);
      res.found.push(key); res.hit = true; if (on1) res.ticked++; else res.unticked++;
    });
  });
  // every tick and colour in a handful of calls (not one call per cell)
  var go = function (l, f) { if (l.length) f(sh.getRangeList(l)); };
  go(B.on.box, function (r) { r.check(); }); go(B.off.box, function (r) { r.uncheck(); });
  go(B.on.pink, function (r) { r.setBackground('#f4cccc'); }); go(B.off.pink, function (r) { r.setBackground(null); });
  go(B.on.cert, function (r) { r.setFontColor('#e06666'); }); go(B.off.cert, function (r) { r.setFontColor(null); });
  go(B.on.pass, function (r) { r.setFontColor('#d93025'); }); go(B.off.pass, function (r) { r.setFontColor(null); });
  go(B.on.desc, function (r) { r.setBackground('#cc0000'); }); go(B.off.desc, function (r) { r.setBackground(null); });
  return res;
}

// Operations Order List after rejects: "Sheet Cost" (F) = purchase cost after rejects in dark gray; "$ Diff" (G, a formula) gets red text;
// "Cost" (E) gets the OG cost only when it's empty (never replaces a typed cost).
function opssheetcost_(sh, b) {
  var po = String(b.po || '').replace(/\D/g, ''), cost = Number(b.cost); if (!po || !(cost >= 0)) return { error: 'Need a PO number and a cost' };
  var row = poRow_(sh, po, b.poCol); if (row < 0) return { error: 'PO ' + po + ' is not in column B of ' + sh.getName() };
  var head = sh.getRange(1, 1, Math.min(5, sh.getLastRow()), Math.min(sh.getLastColumn(), 40)).getDisplayValues(), fc = -1, gc = -1, ec = -1;
  head.forEach(function (r) { r.forEach(function (v, c) { var t = String(v).trim(); if (fc < 0 && /^sheet cost$/i.test(t)) fc = c + 1; if (gc < 0 && /^\$?\s*diff/i.test(t)) gc = c + 1; if (ec < 0 && /^cost$/i.test(t)) ec = c + 1; }); });
  if (fc < 0) fc = 6; if (gc < 0) gc = fc + 1; if (ec < 0) ec = 5;
  sh.getRange(row, fc).setValue(cost).setNumberFormat('$#,##0.00').setFontColor('#666666');
  sh.getRange(row, gc).setFontColor('#ff0000');
  var res = { ok: true, row: row, sheetCost: cost, col: fc };
  if (b.og != null && Number(b.og) > 0) { var e = sh.getRange(row, ec); if (String(e.getDisplayValue()).trim() === '') { e.setValue(Number(b.og)).setNumberFormat('$#,##0.00').setNote('Cost set by AC Vendors (purchase cost before rejects) · ' + new Date().toLocaleString()); res.costFilled = true; } }
  return res;
}

// One row per event (step changes, packages received) on an "ACV Log" tab, created on first use.
function log_(ss, r) {
  var lg = ss.getSheetByName('ACV Log');
  if (!lg) { lg = ss.insertSheet('ACV Log'); lg.appendRow(['Time', 'PO', 'Collection', 'Vendor', 'Event', 'Detail', 'By']); lg.setFrozenRows(1); lg.getRange(1, 1, 1, 7).setFontWeight('bold'); }
  lg.appendRow([r.at || new Date(), r.po || '', r.name || '', r.vendor || '', r.event || '', r.detail || '', r.by || '']);
  return { ok: true, logged: true };
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// Open the /exec URL in a browser to check the deployment is live.
function doGet() { return out_({ ok: true, app: "ACV Sheet Writer", version: "pocost-15", secretSet: !!PropertiesService.getScriptProperties().getProperty("SECRET") }); }

// Run this once from the editor (pick "authorize" in the function list → Run → Allow) after updating the script,
// so Google grants every permission the app needs (Sheets, Drive to open sheet chips, outside calls for chips).
function authorize() {
  DriveApp.getRootFolder();
  UrlFetchApp.getRequest('https://sheets.googleapis.com/');
  Logger.log('Authorized. Now Deploy → Manage deployments → Edit → New version → Deploy.');
}
