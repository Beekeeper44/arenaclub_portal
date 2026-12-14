// Shared Neon helpers for the API routes. Tables are created on first use.
const { neon } = require('@neondatabase/serverless');
const crypto = require('crypto');

const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const sql = url ? neon(url) : null;

let ready = null;
async function init() {
  if (!sql) throw Object.assign(new Error('DATABASE_URL is not set'), { status: 500 });
  if (ready) return ready;
  ready = (async () => {
    // Fast path: everything already set up -> one quick query instead of ~10 (saves time on every cold start).
    try {
      const [ok] = await sql`SELECT to_regclass('public.acv_imgs') IS NOT NULL AND to_regclass('public.acv_kv') IS NOT NULL AND to_regclass('public.acv_cur') IS NOT NULL AND to_regclass('public.acv_msgs') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'acv_users' AND column_name = 'parent_id') AND EXISTS (SELECT 1 FROM acv_users LIMIT 1) AS ready`;
      if (ok && ok.ready) return;
    } catch (e) { /* first run: fall through and create everything */ }
    await sql`CREATE TABLE IF NOT EXISTS acv_users (
      id text PRIMARY KEY, email text UNIQUE NOT NULL, name text NOT NULL DEFAULT '', company text NOT NULL DEFAULT '',
      role text NOT NULL DEFAULT 'vendor', active boolean NOT NULL DEFAULT true, deleted boolean NOT NULL DEFAULT false,
      pw_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`ALTER TABLE acv_users ADD COLUMN IF NOT EXISTS last_login timestamptz`;
    await sql`ALTER TABLE acv_users ADD COLUMN IF NOT EXISTS phone text NOT NULL DEFAULT ''`;
    await sql`CREATE TABLE IF NOT EXISTS acv_imgs (id text PRIMARY KEY, owner_id text, data text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`ALTER TABLE acv_users ADD COLUMN IF NOT EXISTS photo text NOT NULL DEFAULT ''`;
    // Vendor sub-users: a person on a vendor's team. parent_id = the vendor's main account; they share its POs, batch, messages and budget.
    await sql`ALTER TABLE acv_users ADD COLUMN IF NOT EXISTS parent_id text`;
    await sql`CREATE TABLE IF NOT EXISTS acv_sessions (
      token text PRIMARY KEY, user_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL)`;
    await sql`CREATE TABLE IF NOT EXISTS acv_pos (
      id text PRIMARY KEY, owner_id text, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
    // Current batch, one row per card, so two people scanning on the same account never overwrite each other.
    await sql`CREATE TABLE IF NOT EXISTS acv_cur (
      user_id text NOT NULL, cert text NOT NULL, data jsonb NOT NULL, pos double precision NOT NULL DEFAULT 0, deleted boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, cert))`;
    // Messages: one thread per vendor account, between that vendor and the Arena Club team.
    await sql`CREATE TABLE IF NOT EXISTS acv_msgs (
      id text PRIMARY KEY, vendor_id text NOT NULL, from_id text NOT NULL, from_name text NOT NULL DEFAULT '', from_staff boolean NOT NULL DEFAULT false,
      body text NOT NULL, at double precision NOT NULL)`;
    await sql`CREATE TABLE IF NOT EXISTS acv_kv (
      key text PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM acv_users`;
    if (n === 0) {
      // First run: seed the starting accounts. Change these passwords after you sign in.
      const seeds = [
        ['u1', 'alan@arenaclub.com', 'Alan Bailey', 'Arena Club', 'super', process.env.SUPER_ADMIN_PASSWORD || 'alan123'],
        ['u2', 'slabsource@yahoo.com', 'Dana Whitfield', 'Slab Source', 'vendor', 'ss123'],
      ];
      for (const [id, email, name, company, role, pw] of seeds) {
        await sql`INSERT INTO acv_users (id,email,name,company,role,pw_hash) VALUES (${id},${email},${name},${company},${role},${hashPw(pw)}) ON CONFLICT DO NOTHING`;
      }
    }
  })().catch(e => { ready = null; throw e; });
  return ready;
}

function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pw), salt, 32).toString('hex');
  return `scrypt$${salt}$${h}`;
}
function checkPw(pw, stored) {
  const [, salt, h] = String(stored || '').split('$');
  if (!salt || !h) return false;
  const got = crypto.scryptSync(String(pw), salt, 32);
  const want = Buffer.from(h, 'hex');
  return want.length === got.length && crypto.timingSafeEqual(got, want);
}

const isStaff = u => !!u && ['super', 'admin', 'member'].includes(u.role);
const publicUser = u => u && ({ id: u.id, email: u.email, name: u.name, company: u.company, role: u.role, active: u.active, created: u.created_at, lastLogin: u.last_login || null, phone: u.phone || '', photo: u.photo || '', parent: u.parent_id || null });
// The vendor account whose data a user works in: a sub-user works in their main account's POs, batch, messages and budget.
const acctOf = u => (u && u.role === 'vendor' && u.parent_id) ? u.parent_id : (u && u.id);

async function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await sql`INSERT INTO acv_sessions (token,user_id,expires_at) VALUES (${token},${userId}, now() + interval '30 days')`;
  return token;
}
async function currentUser(req) {
  const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(req.headers.authorization || '');
  if (!m) return null;
  const rows = await sql`SELECT u.* FROM acv_sessions s JOIN acv_users u ON u.id = s.user_id
    WHERE s.token = ${m[1]} AND s.expires_at > now() AND u.active AND NOT u.deleted`;
  const u = rows[0] || null;
  if (u && u.parent_id) { // a sub-user only signs in while their vendor's main account is on
    const [main] = await sql`SELECT id, company FROM acv_users WHERE id = ${u.parent_id} AND active AND NOT deleted`;
    if (!main) return null;
    u.company = main.company || u.company;
  }
  return u;
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return {}; } }
  return {};
}
function send(res, status, body) { res.setHeader('Cache-Control', 'no-store'); return res.status(status).json(body); }
function fail(res, e) { const s = e.status || 500; return send(res, s, { error: s === 500 ? 'Server error' : e.message, detail: s === 500 ? String(e.message || e).slice(0, 200) : undefined }); }
const err = (status, message) => Object.assign(new Error(message), { status });

module.exports = { sql, init, hashPw, checkPw, isStaff, publicUser, acctOf, newSession, currentUser, readBody, send, fail, err };
