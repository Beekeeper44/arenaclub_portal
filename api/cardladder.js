// Vercel serverless function: GET /api/cardladder?cert=12345678&grader=psa
// Proxies Card Ladder's /estimate so the API key never reaches the browser.
// Set CARDLADDER_API_KEY in Vercel → Project → Settings → Environment Variables.
const CL_URL = process.env.CARDLADDER_URL || 'https://gateway-v1-7m6abs4l.uc.gateway.dev/estimate';
const GRADERS = new Set(['psa', 'bgs', 'sgc', 'cgc']);
let AUTH = 'header'; // remembers which way the gateway accepts the key, so each lookup is one call, not two

module.exports = async (req, res) => {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  const key = process.env.CARDLADDER_API_KEY;
  if (!key) return res.status(500).json({ error: 'CARDLADDER_API_KEY is not set' });

  if (req.query.warm) { res.setHeader('Cache-Control', 'no-store'); return res.status(204).end(); } // wakes the function before the first scan
  const cert = String(req.query.cert || '').replace(/[^0-9A-Za-z-]/g, '');
  const grader = String(req.query.grader || 'psa').toLowerCase();
  if (!cert || cert.length > 20) return res.status(400).json({ error: 'cert is required' });
  if (!GRADERS.has(grader)) return res.status(400).json({ error: 'grader must be psa, bgs, sgc or cgc' });

  const url = `${CL_URL}?cert=${encodeURIComponent(cert)}&grader=${grader}`;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    const viaHeader = () => fetch(url, { headers: { 'x-api-key': key }, signal: ctrl.signal });
    const viaQuery = () => fetch(`${url}&key=${encodeURIComponent(key)}`, { signal: ctrl.signal });
    // Google API Gateway sometimes wants the key in the query string instead of the header.
    let r = await (AUTH === 'query' ? viaQuery() : viaHeader());
    if (r.status === 401 || r.status === 403) { AUTH = AUTH === 'query' ? 'header' : 'query'; r = await (AUTH === 'query' ? viaQuery() : viaHeader()); }
    clearTimeout(t);
    const text = await r.text();
    if (!r.ok) return res.status(r.status).json({ error: 'Card Ladder error', status: r.status, detail: text.slice(0, 300) });
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(text);
  } catch (e) {
    return res.status(502).json({ error: e.name === 'AbortError' ? 'Card Ladder timed out' : 'Card Ladder unreachable' });
  }
};
