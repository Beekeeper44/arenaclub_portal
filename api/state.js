// GET /api/state -> everything this user may see.  POST /api/state {kind, ...} -> save one thing.
const { sql, init, hashPw, isStaff, publicUser, acctOf, currentUser, readBody, send, fail, err } = require('./_lib/db');

// Who may move a PO from one status to another. Super Admin may also jump any step (demo).
const VENDOR_STEPS = { 'new>draft': 1, 'draft>draft': 1, 'draft>review': 1, 'finalize>approved': 1, 'finalize>signoff': 1, 'finalize>inprogress': 1, 'finalize>review': 1, 'approved>transit': 1, 'transit>transit': 1 };
const STAFF_STEPS = { 'review>inprogress': 1, 'review>draft': 1, 'inprogress>finalize': 1, 'inprogress>draft': 1, 'finalize>inprogress': 1, 'signoff>approved': 1, 'signoff>inprogress': 1, 'transit>arrived': 1, 'transit>transit': 1,
  'arrived>processing': 1, 'processing>released': 1, 'released>paid': 1 };
const LEGACY = { submitted: 'review', reviewed: 'finalize', finalized: 'approved', qa: 'processing', grading: 'processing' };
const norm = s => LEGACY[s] || s || 'draft';

// Message threads a vendor person can see. Main account: its Arena Club thread (vendor_id = its id) + a private chat with each
// team member ('team:<memberId>'). Sub-user: only their chat with the main account. Arena Club staff never see team chats.
async function vendorThreads(me) {
  if (me.parent_id) return ['team:' + me.id];
  const subs = await sql`SELECT id FROM acv_users WHERE parent_id = ${me.id} AND NOT deleted`;
  return [me.id].concat(subs.map(r => 'team:' + r.id));
}
async function loadState(me) {
  const staff = isStaff(me), acct = acctOf(me); // a vendor sub-user sees their main account's data
  const pos = staff ? await sql`SELECT data, owner_id FROM acv_pos ORDER BY updated_at DESC`
                    : await sql`SELECT data, owner_id FROM acv_pos WHERE owner_id = ${acct} ORDER BY updated_at DESC`;
  let users;
  if (me.role === 'super') users = await sql`SELECT * FROM acv_users WHERE NOT deleted ORDER BY created_at`;
  else if (me.role === 'admin') users = await sql`SELECT * FROM acv_users WHERE NOT deleted ORDER BY created_at`;
  else if (me.role === 'vendor') users = await sql`SELECT * FROM acv_users WHERE NOT deleted AND (id = ${acct} OR parent_id = ${acct}) ORDER BY created_at`; // the vendor's team
  else users = [me];
  if (!users.some(u => u.id === me.id)) users = [me].concat(users);
  const kv = await sql`SELECT key, data FROM acv_kv WHERE key IN ('budgets','recv','rules','pwreq',${'dismiss:' + me.id},${'cur:' + acct},${'mr:' + me.id},${'tb:' + acct})`;
  const since = Date.now() - 120 * 864e5;
  const msgs = staff ? await sql`SELECT * FROM acv_msgs WHERE at > ${since} AND vendor_id NOT LIKE 'team:%' ORDER BY at DESC LIMIT 4000`
                     : me.parent_id ? await sql`SELECT * FROM acv_msgs WHERE vendor_id = ${'team:' + me.id} ORDER BY at DESC LIMIT 1500`
                     : await sql`SELECT * FROM acv_msgs WHERE vendor_id = ${me.id} OR vendor_id IN (SELECT 'team:' || id FROM acv_users WHERE parent_id = ${me.id} AND NOT deleted) ORDER BY at DESC LIMIT 1500`;
  const curRows = await sql`SELECT data FROM acv_cur WHERE user_id = ${acct} AND NOT deleted ORDER BY pos DESC`;
  const [curAny] = await sql`SELECT count(*)::int AS n FROM acv_cur WHERE user_id = ${acct}`;
  const get = k => (kv.find(r => r.key === k) || {}).data;
  let budgets = (get('budgets') || {}).map || {};
  if (!staff) { const main = acct === me.id ? me : (users.find(u => u.id === acct) || me); budgets = budgets[main.email] ? { [main.email]: budgets[main.email], [me.email]: budgets[main.email] } : {}; }
  const owners = Object.fromEntries(users.map(u => [u.id, u.company]));
  return {
    me: publicUser(me),
    users: users.map(publicUser),
    pos: pos.map(r => ({ ...r.data, owner: r.owner_id, vendor: r.data.vendor || owners[r.owner_id] || '' })),
    budgets,
    rules: (get('rules') || {}).list || [],
    current: curAny.n ? curRows.map(r => r.data) : (get('cur:' + acct) ? (get('cur:' + acct).list || []) : undefined),
    currentName: (get('cur:' + acct) || {}).name || undefined,
    currentLegacy: !curAny.n,
    teamBudget: me.role === 'vendor' ? (((get('tb:' + acct) || {}).map) || {}) : undefined, // monthly allowance per team member (main account sets it)
    pwreqs: ['super', 'admin'].includes(me.role) ? ((get('pwreq') || {}).list || []) : ((get('pwreq') || {}).list || []).filter(r => r.uid === me.id || (me.role === 'vendor' && !me.parent_id && users.some(x => x.id === r.uid && x.parent_id === me.id))),
    recv: staff ? ((get('recv') || {}).rows || []) : [],
    dismissed: (get('dismiss:' + me.id) || {}).ids || [],
    msgs: msgs.reverse().map(m => ({ id: m.id, v: m.vendor_id, from: m.from_id, name: m.from_name, staff: !!m.from_staff, text: m.body, at: Number(m.at) })),
    msgRead: (get('mr:' + me.id) || {}).map || {},
  };
}

async function savePO(me, po) {
  if (!po || typeof po !== 'object' || !po.id) throw err(400, 'Missing PO');
  const id = String(po.id).slice(0, 60);
  if (JSON.stringify(po).length > 4000000) throw err(413, 'PO is too large to save in one go');
  const [cur] = await sql`SELECT data, owner_id FROM acv_pos WHERE id = ${id}`;
  const from = cur ? norm(cur.data.status) : 'new', to = norm(po.status);
  const staff = isStaff(me);
  if (!staff) {
    if (cur && cur.owner_id !== acctOf(me)) throw err(403, 'Not your PO');
    if (!VENDOR_STEPS[`${from}>${to}`] && from !== to) throw err(403, `A vendor can't move a PO from ${from} to ${to}`);
    if (cur && from !== 'draft' && from === to) {
      // after submitting, a vendor may only change the name or sheet link, not the cards
      po = { ...cur.data, name: po.name, _name: po._name, _sheet: po._sheet, _metaAt: po._metaAt };
    }
  } else if (from !== to && from !== 'new' && me.role !== 'super' && !STAFF_STEPS[`${from}>${to}`]) {
    throw err(403, `Your role can't move a PO from ${from} to ${to}`);
  }
  // name + sheet link: the newest edit wins, so an older copy from another device can't undo a rename
  if (cur && cur.data.compsLocked && (po.compsLocked !== false || me.role === 'vendor') && Array.isArray(cur.data.cards) && Array.isArray(po.cards)) {
    // comps are locked after Buying completes the PO: keep the locked comp on every card
    const lockC = Object.fromEntries(cur.data.cards.map(c => [String(c.cert), c.comp]));
    const lc = cur.data.lockedCost != null ? cur.data.lockedCost : (cur.data.sheetCost != null ? cur.data.sheetCost : po.lockedCost);
    po = { ...po, compsLocked: true, lockedAt: cur.data.lockedAt, lockedBy: cur.data.lockedBy, lockedCost: lc, sheetCost: lc != null ? lc : po.sheetCost, cards: po.cards.map(c => (String(c.cert) in lockC ? { ...c, comp: lockC[String(c.cert)] } : c)) };
  }
  // a copy that never read the sheet must not blank the purchase cost
  if (cur && po.sheetCost == null && cur.data.sheetCost != null) po = { ...po, sheetCost: cur.data.sheetCost };
  if (cur && (Number(cur.data._metaAt) || 0) > (Number(po._metaAt) || 0)) {
    po = { ...po, name: cur.data.name, _name: cur.data._name, _sheet: cur.data._sheet, _metaAt: cur.data._metaAt };
  }
  const owner = cur ? cur.owner_id : (staff ? (po.owner || null) : acctOf(me));
  const data = { ...po, id, owner: undefined };
  await sql`INSERT INTO acv_pos (id, owner_id, data, updated_at) VALUES (${id}, ${owner}, ${JSON.stringify(data)}::jsonb, now())
    ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
}

async function saveUsers(me, list) {
  if (!Array.isArray(list)) throw err(400, 'Missing users');
  if (!['super', 'admin'].includes(me.role)) throw err(403, 'Your role can’t change accounts');
  for (const u of list.slice(0, 500)) {
    if (!u || !u.email) continue;
    const email = String(u.email).trim().toLowerCase();
    let [cur] = await sql`SELECT * FROM acv_users WHERE id = ${String(u.id || '')} LIMIT 1`;
    if (!cur) [cur] = await sql`SELECT * FROM acv_users WHERE email = ${email} AND NOT deleted LIMIT 1`;
    const role = u.admin ? (['super', 'admin', 'member'].includes(u.role) ? u.role : 'admin') : 'vendor';
    if (!cur) {
      if (!u.pw) continue;
      if (me.role !== 'super' && role === 'super') continue; // only a Super Admin can add a Super Admin
      await sql`DELETE FROM acv_users WHERE email = ${email} AND deleted`;
      await sql`INSERT INTO acv_users (id,email,name,company,role,active,pw_hash)
        VALUES (${String(u.id || 'u' + Date.now())},${email},${String(u.name || '').slice(0, 80)},${String(u.company || '').slice(0, 80)},${role},${u.active !== false},${hashPw(u.pw)})`;
      continue;
    }
    if (me.role === 'admin' && cur.role === 'super' && cur.id !== me.id) continue; // Admins can't edit Super Admins
    // name / email / company edits
    const name = String(u.name || cur.name || '').slice(0, 80), company = String(u.company ?? cur.company ?? '').slice(0, 80);
    let newEmail = cur.email;
    if (email !== cur.email) {
      const [dup] = await sql`SELECT id, deleted FROM acv_users WHERE email = ${email} AND id <> ${cur.id} LIMIT 1`;
      if (dup && dup.deleted) await sql`DELETE FROM acv_users WHERE id = ${dup.id}`;
      if (!dup || dup.deleted) newEmail = email;
    }
    if (name !== cur.name || company !== (cur.company || '') || newEmail !== cur.email)
      await sql`UPDATE acv_users SET name = ${name}, company = ${company}, email = ${newEmail} WHERE id = ${cur.id}`;
    if (cur.id === me.id) continue; // nobody changes their own role, on/off or removal
    const deleted = !!u.deleted && (me.role === 'super' || cur.role !== 'super');
    let newRole = cur.role;
    if (cur.role !== 'vendor' && role !== 'vendor') { // team roles only; vendors stay vendors
      if (me.role === 'super') newRole = role; else if (role !== 'super') newRole = role;
    }
    const active = u.active !== false && !deleted;
    if (cur.role === newRole && cur.active === active && cur.deleted === deleted) continue;
    await sql`UPDATE acv_users SET role = ${newRole}, active = ${active}, deleted = ${deleted} WHERE id = ${cur.id}`;
    if (!active || deleted) await sql`DELETE FROM acv_sessions WHERE user_id = ${cur.id}`;
  }
}

module.exports = async (req, res) => {
  try {
    await init();
    const me = await currentUser(req);
    if (!me) throw err(401, 'Not signed in');
    if (req.method === 'GET' && req.query && req.query.v) { // tiny "has anything changed?" check the app runs every 2 s
      const staff = me.role !== 'vendor';
      const acct = acctOf(me);
      const [p] = staff ? await sql`SELECT count(*)::int n, coalesce(extract(epoch from max(updated_at)),0) t FROM acv_pos`
                        : await sql`SELECT count(*)::int n, coalesce(extract(epoch from max(updated_at)),0) t FROM acv_pos WHERE owner_id = ${acct}`;
      const [cu] = await sql`SELECT count(*)::int n, coalesce(extract(epoch from max(updated_at)),0) t FROM acv_cur WHERE user_id = ${acct}`;
      const [k] = await sql`SELECT coalesce(extract(epoch from max(updated_at)),0) t FROM acv_kv WHERE key IN ('budgets','recv','rules','pwreq',${'dismiss:' + me.id},${'cur:' + acct},${'mr:' + me.id},${'tb:' + acct})`;
      const [ms] = staff ? await sql`SELECT count(*)::int n, coalesce(max(at),0) t FROM acv_msgs WHERE vendor_id NOT LIKE 'team:%'`
        : me.parent_id ? await sql`SELECT count(*)::int n, coalesce(max(at),0) t FROM acv_msgs WHERE vendor_id = ${'team:' + me.id}`
        : await sql`SELECT count(*)::int n, coalesce(max(at),0) t FROM acv_msgs WHERE vendor_id = ${me.id} OR vendor_id IN (SELECT 'team:' || id FROM acv_users WHERE parent_id = ${me.id} AND NOT deleted)`;
      const [u] = staff ? await sql`SELECT count(*)::int n, coalesce(extract(epoch from max(last_login)),0) t FROM acv_users`
                        : await sql`SELECT count(*)::int n, coalesce(extract(epoch from max(created_at)),0) t FROM acv_users WHERE NOT deleted AND active AND (id = ${acct} OR parent_id = ${acct})`;
      res.setHeader('Cache-Control', 'no-store');
      return send(res, 200, { v: [p.n, p.t, k.t, u.n, u.t, cu.n, cu.t, ms.n, ms.t].join('|') });
    }
    if (req.method === 'GET' && req.query && req.query.iv) { // Item Verify progress for one PO (shared by the receiving team)
      if (me.role === 'vendor') throw err(403, 'Staff only');
      const [r] = await sql`SELECT data FROM acv_kv WHERE key = ${'iv:' + String(req.query.iv).replace(/\D/g, '').slice(0, 12)}`;
      return send(res, 200, { data: (r && r.data) || null });
    }
    if (req.method === 'GET') return send(res, 200, await loadState(me));
    if (req.method !== 'POST') throw err(405, 'Use GET or POST');
    const b = await readBody(req);
    if (b.kind === 'po') await savePO(me, b.po);
    else if (b.kind === 'rules') {
      if (!['super', 'admin'].includes(me.role)) throw err(403, 'Your role can’t edit rules');
      const list = (Array.isArray(b.list) ? b.list : []).slice(0, 500).map(r => ({ id: String(r.id || '').slice(0, 40), cat: r.cat === 'sports' ? 'sports' : 'tcg', bk: String(r.bk || '').slice(0, 20),
        name: String(r.name || '').slice(0, 400), pct: r.pct == null ? null : Math.max(0, Math.min(500, Math.round(+r.pct) || 0)), note: String(r.note || '').slice(0, 800), by: String(r.by || '').slice(0, 80), on: String(r.on || '').slice(0, 10) })).filter(r => r.id && r.name);
      await sql`INSERT INTO acv_kv (key,data) VALUES ('rules', ${JSON.stringify({ list })}::jsonb) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
    }
    else if (b.kind === 'budgets') {
      if (!['super', 'admin'].includes(me.role)) throw err(403, 'Your role can’t send budgets');
      await sql`INSERT INTO acv_kv (key,data) VALUES ('budgets', ${JSON.stringify({ map: b.map || {} })}::jsonb) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
    } else if (b.kind === 'recv') {
      if (!isStaff(me)) throw err(403, 'Staff only');
      await sql`INSERT INTO acv_kv (key,data) VALUES ('recv', ${JSON.stringify({ rows: (b.rows || []).slice(0, 100) })}::jsonb) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
    } else if (b.kind === 'users') await saveUsers(me, b.list);
    else if (b.kind === 'iv') {
      if (me.role === 'vendor') throw err(403, 'Staff only');
      const po = String(b.po || '').replace(/\D/g, '').slice(0, 12); if (!po) throw err(400, 'Need a PO number');
      const d = b.data && typeof b.data === 'object' ? b.data : {}; if (JSON.stringify(d).length > 1500000) throw err(413, 'Too many scans');
      await sql`INSERT INTO acv_kv (key, data, updated_at) VALUES (${'iv:' + po}, ${JSON.stringify(d)}::jsonb, now()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
      return send(res, 200, { ok: true });
    }
    else if (b.kind === 'dismiss') {
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).slice(-500);
      await sql`INSERT INTO acv_kv (key,data) VALUES (${'dismiss:' + me.id}, ${JSON.stringify({ ids })}::jsonb) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
    }
    else if (b.kind === 'current') {
      const acct = acctOf(me); // the vendor's team shares one current batch
      // Merge, never replace: each device sends only the cards it added/changed and the certs it removed.
      const clean = c => String(c || '').replace(/[^0-9A-Za-z-]/g, '').slice(0, 24);
      let add = Array.isArray(b.add) ? b.add : null, del = Array.isArray(b.del) ? b.del.map(clean).filter(Boolean) : [];
      if (!add && Array.isArray(b.list)) { // older app version: full list
        add = b.list; const keep = new Set(b.list.map(c => clean(c.cert)));
        const have = await sql`SELECT cert FROM acv_cur WHERE user_id = ${acct} AND NOT deleted`; del = have.map(r => r.cert).filter(c => !keep.has(c));
      }
      let i = 0;
      for (const c of (add || []).slice(0, 2000)) { const cert = clean(c && c.cert); if (!cert) continue; const js = JSON.stringify(c);
        if (js.length > 400000) throw err(413, 'A card photo is too large to sync');
        const pos = Number(b.at || Date.now()) - (i++) / 1000;
        await sql`INSERT INTO acv_cur (user_id, cert, data, pos, deleted, updated_at) VALUES (${acct}, ${cert}, ${js}::jsonb, ${pos}, false, now())
          ON CONFLICT (user_id, cert) DO UPDATE SET data = EXCLUDED.data, deleted = false, updated_at = now(), pos = CASE WHEN acv_cur.deleted THEN EXCLUDED.pos ELSE acv_cur.pos END`; }
      for (const cert of del.slice(0, 20000)) await sql`UPDATE acv_cur SET deleted = true, updated_at = now() WHERE user_id = ${acct} AND cert = ${cert}`;
      if (b.name != null) { const data = JSON.stringify({ list: [], name: String(b.name || '').slice(0, 80) });
        await sql`INSERT INTO acv_kv (key,data) VALUES (${'cur:' + acct}, ${data}::jsonb) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`; }
      const rows = await sql`SELECT data FROM acv_cur WHERE user_id = ${acct} AND NOT deleted ORDER BY pos DESC`;
      return send(res, 200, { ok: true, current: rows.map(r => r.data) });
    }
    else if (b.kind === 'msg') { // a message in a vendor's thread
      const text = String(b.text || '').trim().slice(0, 4000);
      if (!text) throw err(400, 'Empty message');
      const staff = me.role !== 'vendor';
      let vid = staff ? String(b.vendorId || '') : acctOf(me);
      if (!staff) { const mine = await vendorThreads(me); const want = String(b.vendorId || '');
        vid = me.parent_id ? 'team:' + me.id : (mine.includes(want) ? want : me.id); } // sub-users only talk to their main account
      const id = String(b.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || ('m' + Date.now() + Math.random().toString(36).slice(2, 7));
      const team = ({ receiving: 'Receiving Team', buying: 'Buying Team' })[String(b.team || '').toLowerCase()] || '';
      const at = Date.now(), name = staff ? ((me.name || 'Arena Club') + (team ? ' · ' + team : '')) : (me.parent_id ? (me.name || me.email) : (me.company || me.name || 'Vendor'));
      if (staff && vid === '*') { // one message to every vendor: a copy lands in each vendor's own chat
        const vs = await sql`SELECT id FROM acv_users WHERE role = 'vendor' AND parent_id IS NULL AND NOT deleted AND active`;
        const g = 'bc_' + id.replace(/^bc_/, '').slice(0, 30);
        for (const v of vs) await sql`INSERT INTO acv_msgs (id, vendor_id, from_id, from_name, from_staff, body, at) VALUES (${g + '_' + v.id}, ${v.id}, ${me.id}, ${name}, true, ${text}, ${at}) ON CONFLICT (id) DO NOTHING`;
        return send(res, 200, { ok: true, sent: vs.length, msg: { id: g, v: '*', from: me.id, name, staff: true, text, at, bc: vs.length } });
      }
      if (staff) { const [v] = await sql`SELECT id FROM acv_users WHERE id = ${vid} AND role = 'vendor' AND parent_id IS NULL AND NOT deleted`; if (!v) throw err(404, 'No such vendor'); }
      await sql`INSERT INTO acv_msgs (id, vendor_id, from_id, from_name, from_staff, body, at) VALUES (${id}, ${vid}, ${me.id}, ${name}, ${staff}, ${text}, ${at}) ON CONFLICT (id) DO NOTHING`;
      const key = 'mr:' + me.id, [cur] = await sql`SELECT data FROM acv_kv WHERE key = ${key}`;
      const map = Object.assign({}, (cur && cur.data && cur.data.map) || {}, { [vid]: at });
      await sql`INSERT INTO acv_kv (key, data, updated_at) VALUES (${key}, ${JSON.stringify({ map })}::jsonb, now()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
      return send(res, 200, { ok: true, msg: { id, v: vid, from: me.id, name, staff, text, at } });
    }
    else if (b.kind === 'msgdel') { // remove a message: your own, or any message if you're an admin / super admin
      const id = String(b.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80); if (!id) throw err(400, 'Missing message');
      const admin = ['super', 'admin'].includes(me.role);
      if (/^bc_[^_]+$/.test(id) && me.role !== 'vendor') { // a broadcast from "All vendors": remove every vendor's copy
        const rows = (await sql`SELECT id, from_id FROM acv_msgs WHERE id LIKE ${id + '%'}`).filter(r => r.id === id || r.id.startsWith(id + '_'));
        if (rows.some(r => r.from_id !== me.id) && !admin) throw err(403, 'You can only remove your own messages');
        for (const r of rows) await sql`DELETE FROM acv_msgs WHERE id = ${r.id}`;
        return send(res, 200, { ok: true, removed: rows.length });
      }
      const [m] = await sql`SELECT id, from_id, vendor_id FROM acv_msgs WHERE id = ${id}`;
      if (!m) return send(res, 200, { ok: true, removed: 0 });
      const mine = m.from_id === me.id;
      if (me.role === 'vendor' ? !(mine && (await vendorThreads(me)).includes(m.vendor_id)) : !(mine || admin || String(m.vendor_id).startsWith('team:'))) throw err(403, 'You can only remove your own messages');
      await sql`DELETE FROM acv_msgs WHERE id = ${id}`;
      return send(res, 200, { ok: true, removed: 1 });
    }
    else if (b.kind === 'msgread') { // how far this person has read a thread
      let vid = String(b.vendorId || '').slice(0, 60); const at = Number(b.at) || Date.now();
      if (me.role === 'vendor') { const mine = await vendorThreads(me); if (!mine.includes(vid)) vid = mine[0]; }
      const key = 'mr:' + me.id, [cur] = await sql`SELECT data FROM acv_kv WHERE key = ${key}`;
      const map = Object.assign({}, (cur && cur.data && cur.data.map) || {});
      if ((map[vid] || 0) < at) { map[vid] = at; await sql`INSERT INTO acv_kv (key, data, updated_at) VALUES (${key}, ${JSON.stringify({ map })}::jsonb, now()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`; }
      return send(res, 200, { ok: true });
    }
    else if (b.kind === 'podelete') {
      const id = String(b.id || '').slice(0, 60);
      const [cur] = await sql`SELECT data, owner_id FROM acv_pos WHERE id = ${id}`;
      if (cur) {
        if (!isStaff(me) && (cur.owner_id !== acctOf(me) || norm(cur.data.status) !== 'draft')) throw err(403, 'Only a draft collection you own can be deleted');
        await sql`DELETE FROM acv_pos WHERE id = ${id}`;
      }
    }
    else if (b.kind === 'profile') {
      const name = String(b.name || '').trim().slice(0, 80) || me.name, phone = String(b.phone || '').trim().slice(0, 40);
      let photo = String(b.photo || ''); if (photo && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo)) throw err(400, 'Photo must be an image');
      if (photo.length > 200000) throw err(400, 'Photo is too large');
      const company = me.role === 'vendor' && !me.parent_id ? (String(b.company || '').trim().slice(0, 80) || me.company) : me.company;
      if (me.role === 'vendor' && !me.parent_id && company !== me.company) await sql`UPDATE acv_users SET company = ${company} WHERE parent_id = ${me.id}`; // the team follows the company name
      await sql`UPDATE acv_users SET name = ${name}, phone = ${phone}, photo = ${photo}, company = ${company} WHERE id = ${me.id}`;
    }
    else if (b.kind === 'pwreq') {
      const [row] = await sql`SELECT data FROM acv_kv WHERE key = 'pwreq'`;
      const list = ((row && row.data && row.data.list) || []).filter(r => r.uid !== me.id).slice(-200);
      list.push({ id: 'pw' + Date.now().toString(36), uid: me.id, email: me.email, name: me.name, company: me.company, at: Date.now() });
      await sql`INSERT INTO acv_kv (key,data) VALUES ('pwreq', ${JSON.stringify({ list })}::jsonb) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
    }
    else if (b.kind === 'resetpw') {
      if (!['super', 'admin'].includes(me.role)) throw err(403, 'Your role can’t reset passwords');
      const [u] = await sql`SELECT * FROM acv_users WHERE id = ${String(b.id || '')} AND NOT deleted`;
      if (!u) throw err(404, 'Account not found');
      if (me.role === 'admin' && u.role === 'super') throw err(403, 'Only a Super Admin can reset a Super Admin password');
      const temp = (String(u.name || 'user').split(' ')[0].toLowerCase().replace(/[^a-z0-9]/g, '') || 'user') + Math.floor(100 + Math.random() * 900);
      await sql`UPDATE acv_users SET pw_hash = ${hashPw(temp)} WHERE id = ${u.id}`;
      await sql`DELETE FROM acv_sessions WHERE user_id = ${u.id}`;
      const [pr] = await sql`SELECT data FROM acv_kv WHERE key = 'pwreq'`;
      if (pr && pr.data && Array.isArray(pr.data.list)) await sql`UPDATE acv_kv SET data = ${JSON.stringify({ list: pr.data.list.filter(r => r.uid !== u.id) })}::jsonb WHERE key = 'pwreq'`;
      return send(res, 200, { ok: true, temp });
    }
    else if (b.kind === 'team') { // a vendor's main account manages its sub-users
      if (me.role !== 'vendor' || me.parent_id) throw err(403, 'Only the main vendor account can manage its team');
      const op = String(b.op || '');
      if (op === 'add') {
        const first = String(b.first || '').trim().slice(0, 40), last = String(b.last || '').trim().slice(0, 40);
        const email = String(b.email || '').trim().toLowerCase(), name = (first || last ? (first + ' ' + last).trim() : String(b.name || '').trim()).slice(0, 80);
        const setPw = b.password == null ? '' : String(b.password);
        if (setPw && setPw.length < 6) throw err(400, 'Password needs at least 6 characters');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw err(400, 'Enter a valid email');
        if (!name) throw err(400, 'Add their name');
        const [dup] = await sql`SELECT id, deleted FROM acv_users WHERE email = ${email} LIMIT 1`;
        if (dup && !dup.deleted) throw err(409, 'That email already has an account');
        if (dup) await sql`DELETE FROM acv_users WHERE id = ${dup.id}`;
        const [{ n }] = await sql`SELECT count(*)::int AS n FROM acv_users WHERE parent_id = ${me.id} AND NOT deleted`;
        if (n >= 25) throw err(400, 'A vendor account can have up to 25 sub-users');
        const temp = setPw || ((name.split(' ')[0].toLowerCase().replace(/[^a-z0-9]/g, '') || 'user') + Math.floor(100 + Math.random() * 900));
        const id = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        await sql`INSERT INTO acv_users (id,email,name,company,role,active,pw_hash,parent_id) VALUES (${id},${email},${name},${me.company || ''},'vendor',true,${hashPw(temp)},${me.id})`;
        const [u] = await sql`SELECT * FROM acv_users WHERE id = ${id}`;
        return send(res, 200, { ok: true, user: publicUser(u), temp: setPw ? null : temp });
      }
      const [u] = await sql`SELECT * FROM acv_users WHERE id = ${String(b.id || '')} AND parent_id = ${me.id} AND NOT deleted`;
      if (!u) throw err(404, 'Not on your team');
      if (op === 'toggle') { const on = b.active !== false; await sql`UPDATE acv_users SET active = ${on} WHERE id = ${u.id}`; if (!on) await sql`DELETE FROM acv_sessions WHERE user_id = ${u.id}`; }
      else if (op === 'remove') { await sql`UPDATE acv_users SET deleted = true, active = false WHERE id = ${u.id}`; await sql`DELETE FROM acv_sessions WHERE user_id = ${u.id}`; }
      else if (op === 'budget') { // monthly allowance for a team member; blank/0 = no limit
        const amt = Math.max(0, Math.round((Number(b.amount) || 0) * 100) / 100), key = 'tb:' + me.id;
        const [row] = await sql`SELECT data FROM acv_kv WHERE key = ${key}`; const map = Object.assign({}, (row && row.data && row.data.map) || {});
        if (amt > 0) map[u.id] = amt; else delete map[u.id];
        await sql`INSERT INTO acv_kv (key, data, updated_at) VALUES (${key}, ${JSON.stringify({ map })}::jsonb, now()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
        return send(res, 200, { ok: true, map });
      }
      else if (op === 'setpw') { // the main account sets a team member's password
        const pw = String(b.password || ''); if (pw.length < 6) throw err(400, 'Password needs at least 6 characters');
        await sql`UPDATE acv_users SET pw_hash = ${hashPw(pw)} WHERE id = ${u.id}`; await sql`DELETE FROM acv_sessions WHERE user_id = ${u.id}`;
        const [pr] = await sql`SELECT data FROM acv_kv WHERE key = 'pwreq'`;
        if (pr && pr.data && Array.isArray(pr.data.list)) await sql`UPDATE acv_kv SET data = ${JSON.stringify({ list: pr.data.list.filter(r => r.uid !== u.id) })}::jsonb WHERE key = 'pwreq'`;
      }
      else if (op === 'resetpw') {
        const temp = (String(u.name || 'user').split(' ')[0].toLowerCase().replace(/[^a-z0-9]/g, '') || 'user') + Math.floor(100 + Math.random() * 900);
        await sql`UPDATE acv_users SET pw_hash = ${hashPw(temp)} WHERE id = ${u.id}`; await sql`DELETE FROM acv_sessions WHERE user_id = ${u.id}`;
        return send(res, 200, { ok: true, temp });
      } else throw err(400, 'Unknown team action');
      return send(res, 200, { ok: true });
    }
    else if (b.kind === 'reset') {
      if (me.role !== 'super') throw err(403, 'Super Admin only');
      await sql`DELETE FROM acv_pos`; await sql`DELETE FROM acv_kv`;
    } else throw err(400, 'Unknown kind');
    return send(res, 200, { ok: true });
  } catch (e) { return fail(res, e); }
};
