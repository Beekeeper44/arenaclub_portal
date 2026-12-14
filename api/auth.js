// POST /api/auth  {action:'login'|'signup'|'logout', ...}   GET /api/auth -> current user
const { sql, init, hashPw, checkPw, publicUser, newSession, currentUser, readBody, send, fail, err } = require('./_lib/db');
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

module.exports = async (req, res) => {
  try {
    await init();
    if (req.method === 'GET') {
      const me = await currentUser(req);
      return me ? send(res, 200, { user: publicUser(me) }) : send(res, 401, { error: 'Not signed in' });
    }
    if (req.method !== 'POST') throw err(405, 'Use GET or POST');
    const b = await readBody(req);

    if (b.action === 'login') {
      const email = String(b.email || '').trim().toLowerCase();
      const rows = await sql`SELECT * FROM acv_users WHERE email = ${email} AND NOT deleted`;
      const u = rows[0];
      if (!u || !checkPw(b.password || '', u.pw_hash)) throw err(401, 'Wrong email or password.');
      if (!u.active) throw err(403, 'This account is turned off. Contact Arena Club.');
      if (u.parent_id) { // a vendor sub-user: their company's main account must be on
        const [main] = await sql`SELECT company FROM acv_users WHERE id = ${u.parent_id} AND active AND NOT deleted`;
        if (!main) throw err(403, 'Your company account is turned off. Contact your account owner or Arena Club.');
        u.company = main.company || u.company;
      }
      await sql`UPDATE acv_users SET last_login = now() WHERE id = ${u.id}`;
      return send(res, 200, { token: await newSession(u.id), user: publicUser({ ...u, last_login: new Date() }) });
    }

    if (b.action === 'signup') {
      const email = String(b.email || '').trim().toLowerCase(), name = String(b.name || '').trim().slice(0, 80);
      const pw = String(b.password || '');
      if (!name) throw err(400, 'Enter your name.');
      if (!EMAIL.test(email)) throw err(400, 'Enter a valid email address.');
      if (pw.length < 6) throw err(400, 'Password must be at least 6 characters.');
      const team = /@arenaclub\.com$/.test(email);
      const company = team ? 'Arena Club' : String(b.company || '').trim().slice(0, 80);
      if (!team && !company) throw err(400, 'Enter your company name.');
      const live = await sql`SELECT id FROM acv_users WHERE email = ${email} AND NOT deleted`;
      if (live.length) throw err(409, 'That email already has an account. Sign in instead.');
      await sql`DELETE FROM acv_users WHERE email = ${email} AND deleted`;
      const id = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      // Team accounts wait for a Super Admin to turn them on (anyone can type an @arenaclub.com address).
      const active = !team;
      await sql`INSERT INTO acv_users (id,email,name,company,role,active,pw_hash) VALUES (${id},${email},${name},${company},${team ? 'member' : 'vendor'},${active},${hashPw(pw)})`;
      if (!active) return send(res, 200, { pending: true });
      const [u] = await sql`SELECT * FROM acv_users WHERE id = ${id}`;
      return send(res, 200, { token: await newSession(id), user: publicUser(u) });
    }

    if (b.action === 'changepw') {
      const me = await currentUser(req); if (!me) throw err(401, 'Not signed in');
      const [u] = await sql`SELECT * FROM acv_users WHERE id = ${me.id}`;
      if (!checkPw(String(b.current || ''), u.pw_hash)) throw err(400, 'Current password is wrong.');
      const pw = String(b.password || ''); if (pw.length < 6) throw err(400, 'New password must be at least 6 characters.');
      await sql`UPDATE acv_users SET pw_hash = ${hashPw(pw)} WHERE id = ${me.id}`;
      return send(res, 200, { ok: true });
    }

    if (b.action === 'logout') {
      const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(req.headers.authorization || '');
      if (m) await sql`DELETE FROM acv_sessions WHERE token = ${m[1]}`;
      return send(res, 200, { ok: true });
    }
    throw err(400, 'Unknown action');
  } catch (e) { return fail(res, e); }
};
