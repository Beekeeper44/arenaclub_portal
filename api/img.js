// Card photos are stored on their own so collections can hold any number of cards.
// POST /api/img {data:'data:image/jpeg;base64,...'} -> {id, url}   (signed in)
// GET  /api/img?id=...                              -> the image   (id is long and random)
const crypto = require('crypto');
const { sql, init, currentUser, readBody, send, fail, err } = require('./_lib/db');

module.exports = async (req, res) => {
  try {
    await init();
    if (req.method === 'GET') {
      const id = String(req.query.id || '');
      if (!/^[a-f0-9]{32}$/.test(id)) throw err(400, 'Bad id');
      const [row] = await sql`SELECT data FROM acv_imgs WHERE id = ${id}`;
      if (!row) throw err(404, 'Not found');
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(row.data);
      if (!m) throw err(500, 'Bad image');
      res.setHeader('Content-Type', m[1]);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.statusCode = 200;
      return res.end(Buffer.from(m[2], 'base64'));
    }
    if (req.method !== 'POST') throw err(405, 'GET or POST');
    const me = await currentUser(req); if (!me) throw err(401, 'Not signed in');
    const b = await readBody(req);
    const data = String(b.data || '');
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) throw err(400, 'Not an image');
    if (data.length > 1500000) throw err(413, 'Image is too large');
    const id = crypto.createHash('sha256').update(data).digest('hex').slice(0, 32); // same photo -> same id
    await sql`INSERT INTO acv_imgs (id, owner_id, data) VALUES (${id}, ${me.id}, ${data}) ON CONFLICT (id) DO NOTHING`;
    return send(res, 200, { id, url: '/api/img?id=' + id });
  } catch (e) { return fail(res, e); }
};
