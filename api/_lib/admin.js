// Arena admin API, signed in the same way as ev-bot / TAG-BOT / ORDER-BOT: a SuperTokens session is created for
// ADMIN_SESSION_USER_ID and sent to admin-api as the sAccessToken cookie.
// Admin only accepts sessions from its own SuperTokens tenant, "arena-admin" (a session made in the default "public"
// tenant gets 403 "invalid claim"), and checks the role/permission claims and, for MFA accounts, the st-mfa claim.
// Env: SUPERTOKENS_CONNECTION_URI, SUPERTOKENS_API_KEY, ADMIN_SESSION_USER_ID, ADMIN_API_BASE (default https://admin-api.arenaclub.com)
// Optional: ADMIN_SESSION_TENANT_ID (default arena-admin), ADMIN_SESSION_MFA_DONE=true (admin user signs in with two-step),
//           SUPERTOKENS_CDI_VERSION (default 3.0; tenant paths need 3.0+)
const env = (k, d = '') => String(process.env[k] || d).trim().replace(/^["']|["']$/g, '');
const tenant = () => env('ADMIN_SESSION_TENANT_ID', 'arena-admin') || 'arena-admin';
let cached = null;

async function core(path, { method = 'GET', body, tenantPath = true } = {}) {
  const uri = env('SUPERTOKENS_CONNECTION_URI').replace(/\/$/, ''), key = env('SUPERTOKENS_API_KEY');
  const t = tenant(), prefix = tenantPath && t !== 'public' ? '/' + encodeURIComponent(t) : '';
  const r = await fetch(uri + prefix + path, {
    method,
    headers: { 'content-type': 'application/json', 'api-key': key, rid: 'session', 'cdi-version': env('SUPERTOKENS_CDI_VERSION', '3.0') },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  return { r, j };
}

async function newSession() {
  const uri = env('SUPERTOKENS_CONNECTION_URI'), key = env('SUPERTOKENS_API_KEY'), userId = env('ADMIN_SESSION_USER_ID');
  if (!uri || !key || !userId) throw Object.assign(new Error('Admin is not connected: set SUPERTOKENS_CONNECTION_URI, SUPERTOKENS_API_KEY and ADMIN_SESSION_USER_ID in Vercel (same values as ev-bot).'), { status: 500 });
  const now = Date.now(), claims = {};
  // roles + permissions of the admin user, as admin's own sign-in puts them in the token (st-role / st-perm)
  try {
    const { j: rj } = await core(`/recipe/user/roles?userId=${encodeURIComponent(userId)}`);
    const roles = (rj && Array.isArray(rj.roles)) ? rj.roles : [];
    const perms = new Set();
    for (const role of roles) {
      const { j: pj } = await core(`/recipe/role/permissions?role=${encodeURIComponent(role)}`, { tenantPath: false });
      ((pj && pj.permissions) || []).forEach(p => perms.add(p));
    }
    claims['st-role'] = { v: roles, t: now };
    claims['st-perm'] = { v: [...perms], t: now };
  } catch (e) { /* roles unavailable: admin will say which claim is missing */ }
  if (/^(1|true|yes)$/i.test(env('ADMIN_SESSION_MFA_DONE'))) claims['st-mfa'] = { c: {}, v: true };
  const { r, j } = await core('/recipe/session', { method: 'POST', body: { userId, userDataInJWT: claims, userDataInDatabase: {}, enableAntiCsrf: false, useDynamicSigningKey: true } });
  const token = j && j.accessToken && j.accessToken.token;
  if (!r.ok || !token) throw Object.assign(new Error(`Admin sign-in failed (${r.status}${j && j.message ? ': ' + j.message : ''}; tenant ${tenant()}).`), { status: 502 });
  cached = { token, exp: Number(j.accessToken.expiry) || Date.now() + 30 * 60 * 1000, tenant: tenant() };
  return token;
}
async function token() { return cached && cached.tenant === tenant() && cached.exp - Date.now() > 60000 ? cached.token : newSession(); }

// A 403 from admin's SuperTokens check, in plain words (same wording as ev-bot)
function explain403(text) {
  const t = String(text || ''), claim = (t.match(/st-[a-z]+|arena-admin[-a-z]*/i) || [])[0];
  if (!/invalid claim|claim/i.test(t)) return '';
  return `Admin rejected the Vendors app's login (invalid claim${claim ? ': ' + claim : ''}; tenant ${tenant()}). Nothing was changed.` +
    (/mfa/i.test(t) ? ' Set ADMIN_SESSION_MFA_DONE=true in Vercel and redeploy.' : /tenant/i.test(t) ? ' Set ADMIN_SESSION_TENANT_ID to arena-admin (or delete it) in Vercel and redeploy.' : '');
}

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
  return { ok: r.ok, status: r.status, json, text, hint: r.status === 403 ? explain403(text) : '' };
}

module.exports = { adminFetch, env, tenant };
