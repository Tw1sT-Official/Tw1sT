import { getDb, ensureSchema, generateId, getAuthedUser, roleAtLeast, setCors } from './_db.js';

const VALID_TYPES = new Set(['chat', 'polls', 'repos', 'alerts']);

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const sql = getDb();
    await ensureSchema(sql);
    const user = await getAuthedUser(sql, req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (user.is_locked) return res.status(403).json({ error: 'Account locked pending trial review.' });

    if (req.method === 'GET') {
      const joinedRows = await sql`SELECT group_id FROM twist_user_groups WHERE user_id = ${user.id}`;
      const joinedGroups = new Set(joinedRows.map((r) => r.group_id));

      const categories = await sql`
        SELECT id, name, sort_order, created_at
        FROM twist_categories
        ORDER BY sort_order ASC, created_at ASC
      `;

      const allChannels = await sql`
        SELECT c.*,
               (SELECT m.body FROM twist_messages m
                WHERE m.channel_id = c.id AND m.moderation_status = 'active'
                ORDER BY m.created_at DESC LIMIT 1) AS last_message
        FROM twist_channels c
        ORDER BY c.is_pinned DESC, c.is_dm ASC, c.is_group ASC, c.created_at ASC
      `;

      const memberRows = await sql`
        SELECT cm.channel_id, u.id, u.username, u.nickname, u.role, u.avatar_url
        FROM twist_channel_members cm
        JOIN twist_users u ON u.id = cm.user_id
      `;
      const membersByCh = {};
      for (const row of memberRows) {
        if (!membersByCh[row.channel_id]) membersByCh[row.channel_id] = [];
        membersByCh[row.channel_id].push(row);
      }

      const visible = allChannels
        .filter((ch) => {
          if (user.role === 'recruit') {
            return ch.id === 'ch_general';
          }
          if (ch.is_dm || ch.is_group) {
            return (membersByCh[ch.id] || []).some((m) => m.id === user.id);
          }
          if (!roleAtLeast(user.role, ch.min_view_role)) return false;
          if (ch.game_group_id && !joinedGroups.has(ch.game_group_id)) return false;
          return true;
        })
        .map((ch) => ({
          ...ch,
          channel_type: ch.channel_type || 'chat',
          can_post: ch.is_dm || ch.is_group ? true : roleAtLeast(user.role, ch.min_post_role),
          members: membersByCh[ch.id] || [],
        }));

      return res.status(200).json({ categories, channels: visible });
    }

    if (req.method === 'POST') {
      if (user.role === 'recruit') {
        return res.status(403).json({ error: 'Recruits cannot create chats or channels.' });
      }
      const mode = (req.body?.mode || 'group').toString();

      if (mode === 'category') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can create categories.' });
        }
        const name = (req.body?.name || '').toString().trim().toUpperCase().slice(0, 32);
        if (name.length < 2) return res.status(400).json({ error: 'Category name must be at least 2 characters.' });
        const id = generateId('cat');
        await sql`
          INSERT INTO twist_categories (id, name, sort_order)
          VALUES (${id}, ${name}, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM twist_categories))
        `;
        return res.status(201).json({ categoryId: id, name });
      }

      if (mode === 'dm') {
        const targetUserId = (req.body?.targetUserId || '').toString().trim();
        if (!targetUserId || targetUserId === user.id) {
          return res.status(400).json({ error: 'Invalid target user.' });
        }
        const pair = [user.id, targetUserId].sort();
        const dmKey = `${pair[0]}:${pair[1]}`;
        const existing = await sql`SELECT id FROM twist_channels WHERE dm_key = ${dmKey}`;
        if (existing.length > 0) return res.status(200).json({ channelId: existing[0].id });

        const id = generateId('dm');
        await sql`
          INSERT INTO twist_channels (id, name, is_dm, dm_key, created_by, channel_type)
          VALUES (${id}, '', TRUE, ${dmKey}, ${user.id}, 'chat')
        `;
        await sql`
          INSERT INTO twist_channel_members (channel_id, user_id)
          VALUES (${id}, ${user.id}), (${id}, ${targetUserId})
          ON CONFLICT DO NOTHING
        `;
        return res.status(201).json({ channelId: id });
      }

      if (mode === 'group') {
        const name = (req.body?.name || '').toString().trim();
        if (name.length < 2 || name.length > 48) {
          return res.status(400).json({ error: 'Group name must be 2–48 chars.' });
        }
        const rawMembers = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];
        const members = new Set([user.id, ...rawMembers.map((x) => String(x).trim()).filter(Boolean)]);
        const id = generateId('grp');
        await sql`
          INSERT INTO twist_channels (id, name, is_group, created_by, channel_type)
          VALUES (${id}, ${name}, TRUE, ${user.id}, 'chat')
        `;
        for (const uid of members) {
          await sql`INSERT INTO twist_channel_members (channel_id, user_id) VALUES (${id}, ${uid}) ON CONFLICT DO NOTHING`;
        }
        return res.status(201).json({ channelId: id });
      }

      // Officer+ create team channel under a category
      if (!roleAtLeast(user.role, 'officer')) {
        return res.status(403).json({ error: 'Only Officers and Founder can create team channels.' });
      }
      const name = (req.body?.name || '').toString().trim().toLowerCase().replace(/\s+/g, '-').slice(0, 36);
      if (name.length < 2) return res.status(400).json({ error: 'Channel name must be at least 2 characters.' });
      const description = (req.body?.description || '').toString().trim().slice(0, 160);
      const minViewRole = (req.body?.minViewRole || 'member').toString().toLowerCase();
      const minPostRole = (req.body?.minPostRole || 'member').toString().toLowerCase();
      const isPinned = req.body?.isPinned === true;
      const categoryId = (req.body?.categoryId || 'cat_twist').toString().trim() || 'cat_twist';
      const rawType = (req.body?.channelType || 'chat').toString().toLowerCase();
      const channelType = VALID_TYPES.has(rawType) ? rawType : 'chat';
      const id = generateId('ch');
      await sql`
        INSERT INTO twist_channels (id, name, description, min_view_role, min_post_role, is_pinned, category_id, channel_type, created_by)
        VALUES (${id}, ${name}, ${description}, ${minViewRole}, ${minPostRole}, ${isPinned}, ${categoryId}, ${channelType}, ${user.id})
      `;
      return res.status(201).json({ channelId: id });
    }

    if (req.method === 'PUT') {
      if (req.body?.target === 'category') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can edit categories.' });
        }
        const categoryId = (req.body?.categoryId || '').toString().trim();
        const name = (req.body?.name || '').toString().trim().toUpperCase().slice(0, 32);
        if (!categoryId || name.length < 2) return res.status(400).json({ error: 'Invalid category.' });
        await sql`UPDATE twist_categories SET name = ${name} WHERE id = ${categoryId}`;
        return res.status(200).json({ ok: true });
      }

      const channelId = (req.body?.channelId || '').toString().trim();
      if (!channelId) return res.status(400).json({ error: 'Missing channelId.' });
      const rows = await sql`SELECT * FROM twist_channels WHERE id = ${channelId}`;
      if (rows.length === 0) return res.status(404).json({ error: 'Channel not found.' });
      const ch = rows[0];

      if (ch.is_group) {
        const mem = await sql`SELECT 1 FROM twist_channel_members WHERE channel_id = ${channelId} AND user_id = ${user.id}`;
        if (mem.length === 0) return res.status(403).json({ error: 'Not a group member.' });
        if (req.body?.name !== undefined) {
          const newName = req.body.name.toString().trim();
          if (newName.length >= 2) {
            await sql`UPDATE twist_channels SET name = ${newName} WHERE id = ${channelId}`;
          }
        }
        if (req.body?.addUserId) {
          await sql`
            INSERT INTO twist_channel_members (channel_id, user_id)
            VALUES (${channelId}, ${req.body.addUserId.toString().trim()})
            ON CONFLICT DO NOTHING
          `;
        }
        return res.status(200).json({ ok: true });
      }

      if (!roleAtLeast(user.role, 'officer')) {
        return res.status(403).json({ error: 'Only Officers and Founder can modify channel settings.' });
      }
      const nextPinned = req.body?.isPinned !== undefined ? req.body.isPinned === true : ch.is_pinned;
      const nextPostRole = req.body?.minPostRole ? req.body.minPostRole.toString().toLowerCase() : ch.min_post_role;
      const nextViewRole = req.body?.minViewRole ? req.body.minViewRole.toString().toLowerCase() : ch.min_view_role;
      const nextCat = req.body?.categoryId ? req.body.categoryId.toString().trim() : ch.category_id;
      const nextName = req.body?.name ? req.body.name.toString().trim().toLowerCase().replace(/\s+/g, '-') : ch.name;
      await sql`
        UPDATE twist_channels
        SET is_pinned = ${nextPinned}, min_post_role = ${nextPostRole},
            min_view_role = ${nextViewRole}, category_id = ${nextCat}, name = ${nextName}
        WHERE id = ${channelId}
      `;
      return res.status(200).json({ ok: true });
    }

    if (req.method === 'DELETE') {
      if (!roleAtLeast(user.role, 'officer')) {
        return res.status(403).json({ error: 'Only Officers and Founder can delete channels or categories.' });
      }
      const categoryId = (req.query?.categoryId || req.body?.categoryId || '').toString().trim();
      if (categoryId) {
        if (categoryId === 'cat_twist') {
          return res.status(400).json({ error: 'Cannot delete the default TW1ST category.' });
        }
        await sql`UPDATE twist_channels SET category_id = 'cat_twist' WHERE category_id = ${categoryId}`;
        await sql`DELETE FROM twist_categories WHERE id = ${categoryId}`;
        return res.status(200).json({ deletedCategory: categoryId });
      }

      const channelId = (req.query?.channelId || req.body?.channelId || '').toString().trim();
      if (!channelId) return res.status(400).json({ error: 'Missing channelId or categoryId.' });
      if (channelId === 'ch_general') {
        return res.status(400).json({ error: 'Cannot delete #general.' });
      }
      await sql`DELETE FROM twist_channels WHERE id = ${channelId}`;
      return res.status(200).json({ deletedChannel: channelId });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
