// GET /api/health -> shows which settings are present and whether the database connects. Never shows secret values.
const { sql, init, send } = require('./_lib/db');
module.exports = async (req, res) => {
  const out = {
    ok: false,
    settings: {
      DATABASE_URL: !!(process.env.DATABASE_URL || process.env.POSTGRES_URL),
      SUPER_ADMIN_PASSWORD: !!process.env.SUPER_ADMIN_PASSWORD,
      CARDLADDER_API_KEY: !!process.env.CARDLADDER_API_KEY,
      METABASE_HOST: !!process.env.METABASE_HOST,
      METABASE_API_KEY: !!process.env.METABASE_API_KEY,
      SHEETS_WRITE_URL: !!process.env.SHEETS_WRITE_URL,
      SHEETS_WRITE_SECRET: !!process.env.SHEETS_WRITE_SECRET,
    },
    database: 'not checked',
  };
  try {
    await init();
    const [u] = await sql`SELECT count(*)::int AS n FROM acv_users`;
    out.database = 'connected';
    out.users = u.n;
    out.ok = true;
  } catch (e) {
    out.database = 'error: ' + String(e && e.message || e).slice(0, 300);
  }
  res.setHeader('Cache-Control', 'no-store');
  return send(res, 200, out);
};
