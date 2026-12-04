// Arena admin API, signed in the same way as TAG-BOT / ORDER-BOT / ev-bot: a SuperTokens session is created
// for ADMIN_SESSION_USER_ID and sent to admin-api as the sAccessToken cookie.
// Env: SUPERTOKENS_CONNECTION_URI, SUPERTOKENS_API_KEY, ADMIN_SESSION_USER_ID, ADMIN_API_BASE (default https://admin-api.arenaclub.com)
const env = (k, d = '') => String(process.env[k] || d).trim().replace(/^["']|["']$/g, '');
let cached = null;

async function newSession() {
  const uri = env('SUPERTOKENS_CONNECTION_URI').replace(/\/$/, ''), key = env('SUPERTOKENS_API_KEY'), userId = env('ADMIN_SESSION_USER_ID');
  if (!uri || !key || !userId) throw Object.assign(new Error('Admin is not connected: set SUPERTOKENS_CONNECTION_URI, SUPERTOKENS_API_KEY and ADMIN_SESSION_USER_ID in Vercel (same values as ORDER-BOT).'), { status: 500 });
  const r = await fetch(`${uri}/recipe/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'api-key': key, rid: 'session', 'cdi-version': env('SUPERTOKENS_CDI_VERSION', '2.21') },
    body: JSON.stringify({ userId, userDataInJWT: {}, userDataInDatabase: {}, enableAntiCsrf: false, useDynamicSigningKey: true }),
  });
  const j = await r.json().catch(() => ({}));
  const token = j && j.accessToken && j.accessToken.token;
  if (!r.ok || !token) throw Object.assign(new Error(`Admin sign-in failed (${r.status}).`), { status: 502 });
  cached = { token, exp: Number(j.accessToken.expiry) || Date.now() + 30 * 60 * 1000 };
  return token;
}
async function token() { return cached && cached.exp - Date.now() > 60000 ? cached.token : newSession(); }

async function adminFetch(path, { method = 'GET', body } = {}) {
  const base = env('ADMIN_API_BASE', 'https://admin-api.arenaclub.com').replace(/\/$/, '');
  const call = t => fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/plain, */*', cookie: `sAccessToken=${t}`, 'st-auth-mode': 'cookie', rid: 'anti-csrf', origin: 'https://admin.arenaclub.com', referer: 'https://admin.arenaclub.com/' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let r = await call(await token());
  if (r.status === 401) { cached = null; r = await call(await token()); }
  const text = await r.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch (e) {}
  return { ok: r.ok, status: r.status, json, text };
}

module.exports = { adminFetch, env };
