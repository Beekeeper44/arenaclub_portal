// GET /api/duplicates?desc=...&name=...&number=...&grader=psa&grade=10
// Counts how many copies Arena Club already holds, from Metabase question 36730 ("Duplicates").
// Env: METABASE_HOST (e.g. https://arena-club.metabaseapp.com), METABASE_API_KEY, optional DUPES_QUESTION_ID.
const { init, currentUser, isStaff, send, fail, err } = require('./_lib/db');
const QID = process.env.DUPES_QUESTION_ID || '36730';
let cache = { at: 0, rows: null, cols: null };

const norm = v => String(v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9#]+/g, ' ').trim();
const pick = (cols, re) => cols.find(c => re.test(c));

async function loadRows() {
  if (cache.rows && Date.now() - cache.at < 10 * 60 * 1000) return cache;
  const host = (process.env.METABASE_HOST || '').replace(/\/$/, ''), key = process.env.METABASE_API_KEY;
  if (!host || !key) throw err(500, 'METABASE_HOST / METABASE_API_KEY are not set');
  const r = await fetch(`${host}/api/card/${QID}/query/json`, { method: 'POST', headers: { 'x-api-key': key, 'Content-Type': 'application/json' } });
  if (!r.ok) throw err(502, `Metabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const rows = await r.json();
  if (!Array.isArray(rows)) throw err(502, 'Metabase did not return rows');
  cache = { at: Date.now(), rows, cols: rows.length ? Object.keys(rows[0]) : [] };
  return cache;
}

module.exports = async (req, res) => {
  try {
    await init();
    const me = await currentUser(req);
    if (!me) throw err(401, 'Not signed in');
    const { rows, cols } = await loadRows();
    if (req.query.warm) return send(res, 200, { ok: true, rows: rows.length });
    if (req.query.columns) return send(res, 200, { question: QID, columns: cols, sample: isStaff(me) ? rows.slice(0, 3) : [] });

    const C = {
      grader: pick(cols, /grad(ing)?[ _]?(company|co)|^grader$/i),
      grade: pick(cols, /^grade$|grade[ _]?(value|number)?$/i),
      count: pick(cols, /count|qty|quantity|copies|dup|total|cards$/i),
    };
    const textCols = cols.filter(c => c !== C.count);
    const want = norm([req.query.name, req.query.number].filter(Boolean).join(' ')).split(' ').filter(t => t.length > 1 || /\d/.test(t));
    const year = (String(req.query.desc || '').match(/\b(19|20)\d{2}\b/) || [])[0];
    const grader = norm(req.query.grader), grade = String(req.query.grade || '').replace(/^g/i, '');
    if (!want.length) throw err(400, 'name is required');

    const hits = rows.filter(r => {
      const blob = ' ' + norm(textCols.map(c => r[c]).join(' ')) + ' ';
      if (!want.every(t => blob.includes(' ' + t + ' ') || blob.includes(t))) return false;
      if (year && !blob.includes(year)) return false;
      if (grader && C.grader && norm(r[C.grader]) && !norm(r[C.grader]).includes(grader)) return false;
      if (grade && C.grade && r[C.grade] != null && String(r[C.grade]).replace(/^g/i, '') !== grade) return false;
      return true;
    });
    const count = hits.reduce((t, r) => t + (C.count && Number(r[C.count]) > 0 ? Number(r[C.count]) : 1), 0);
    res.setHeader('Cache-Control', 'private, max-age=60');
    return send(res, 200, { question: QID, count, matchedRows: hits.length, rows: isStaff(me) ? hits.slice(0, 20) : undefined, columnsUsed: C });
  } catch (e) { return fail(res, e); }
};
