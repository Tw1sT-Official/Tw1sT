import { getDb, ensureSchema, generateId, getAuthedUser, roleAtLeast, setCors } from './_db.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const sql = getDb();
    await ensureSchema(sql);
    const user = await getAuthedUser(sql, req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (user.is_locked || user.role === 'recruit') {
      return res.status(403).json({ error: 'Game groups are unlocked after Recruit promotion.' });
    }

    if (req.method === 'GET') {
      const groups = await sql`SELECT id, name FROM twist_game_groups ORDER BY LOWER(name) ASC`;
      const joined = await sql`SELECT group_id FROM twist_user_groups WHERE user_id = ${user.id}`;
      return res.status(200).json({
        groups,
        joinedGroupIds: joined.map((r) => r.group_id),
      });
    }

    // POST: member toggles joining/leaving a game group OR Officer+ creates a new game group
    if (req.method === 'POST') {
      if (req.body?.action === 'create') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can add game groups.' });
        }
        const name = (req.body?.name || '').toString().trim();
        if (name.length < 2 || name.length > 36) {
          return res.status(400).json({ error: 'Group name must be 2–36 characters.' });
        }
        const gid = generateId('grp');
        const cid = generateId('ch');
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        await sql`INSERT INTO twist_game_groups (id, name) VALUES (${gid}, ${name})`;
        await sql`
          INSERT INTO twist_channels (id, name, description, min_view_role, min_post_role, game_group_id, created_by)
          VALUES (${cid}, ${slug || name.toLowerCase()}, ${name + ' team channel'}, 'member', 'member', ${gid}, ${user.id})
        `;
        await sql`INSERT INTO twist_user_groups (user_id, group_id) VALUES (${user.id}, ${gid}) ON CONFLICT DO NOTHING`;
        return res.status(201).json({ group: { id: gid, name }, channelId: cid });
      }

      const groupId = (req.body?.groupId || '').toString().trim();
      if (!groupId) return res.status(400).json({ error: 'Missing groupId.' });
      const existing = await sql`
        SELECT 1 FROM twist_user_groups WHERE user_id = ${user.id} AND group_id = ${groupId}
      `;
      if (existing.length > 0) {
        await sql`DELETE FROM twist_user_groups WHERE user_id = ${user.id} AND group_id = ${groupId}`;
        return res.status(200).json({ joined: false, groupId });
      }
      await sql`INSERT INTO twist_user_groups (user_id, group_id) VALUES (${user.id}, ${groupId}) ON CONFLICT DO NOTHING`;
      return res.status(200).json({ joined: true, groupId });
    }

    if (req.method === 'DELETE') {
      if (!roleAtLeast(user.role, 'officer')) {
        return res.status(403).json({ error: 'Only Officers and Founder can remove game groups.' });
      }
      const id = (req.query?.id || req.body?.id || '').toString().trim();
      if (!id) return res.status(400).json({ error: 'Missing group id.' });
      await sql`DELETE FROM twist_channels WHERE game_group_id = ${id}`;
      await sql`DELETE FROM twist_game_groups WHERE id = ${id}`;
      return res.status(200).json({ deleted: id });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
