import { del } from '@vercel/blob';
import { getDb, ensureSchema, generateId, getAuthedUser, roleAtLeast, setCors } from './_db.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const sql = getDb();
    await ensureSchema(sql);
    const user = await getAuthedUser(sql, req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (user.is_locked) return res.status(403).json({ error: 'Account locked pending trial review.' });

    // Auto-purge unpinned active messages older than 7 days in unpinned channels (+ delete their Blob images)
    const expired = await sql`
      DELETE FROM twist_messages m
      USING twist_channels c
      WHERE m.channel_id = c.id
        AND m.is_pinned = FALSE
        AND c.is_pinned = FALSE
        AND m.moderation_status = 'active'
        AND m.created_at < NOW() - INTERVAL '7 days'
      RETURNING m.image_url
    `;
    const blobUrls = expired.map((r) => r.image_url).filter((u) => typeof u === 'string' && u.startsWith('https://'));
    if (blobUrls.length > 0 && process.env.BLOB_READ_WRITE_TOKEN) {
      try {
        await del(blobUrls);
      } catch {}
    }

    if (req.method === 'GET') {
      const channelId = (req.query?.channelId || '').toString().trim();
      if (!channelId) return res.status(400).json({ error: 'Missing channelId.' });

      const chRows = await sql`SELECT * FROM twist_channels WHERE id = ${channelId}`;
      if (chRows.length === 0) return res.status(404).json({ error: 'Channel not found.' });
      const ch = chRows[0];

      const messages = await sql`
        SELECT m.id, m.channel_id, m.sender_id, m.body, m.image_url, m.is_pinned,
               m.reactions, m.reply_to_id, m.reply_to_nickname, m.reply_to_snippet,
               m.created_at, (m.created_at + INTERVAL '7 days') AS expires_at,
               u.nickname AS sender_nickname, u.username AS sender_username,
               u.role AS sender_role, u.avatar_url AS sender_avatar_url,
               u.player_class AS sender_class
        FROM twist_messages m
        JOIN twist_users u ON u.id = m.sender_id
        WHERE m.channel_id = ${channelId}
          AND m.moderation_status = 'active'
        ORDER BY m.created_at ASC
        LIMIT 200
      `;
      return res.status(200).json({
        channelPinned: ch.is_pinned,
        canPost: ch.is_dm || ch.is_group ? true : roleAtLeast(user.role, ch.min_post_role),
        messages,
      });
    }

    if (req.method === 'POST') {
      // Check active timeout
      if (user.timeout_until && new Date(user.timeout_until).getTime() > Date.now()) {
        return res.status(403).json({ error: 'You are currently timed out from sending messages.' });
      }

      const channelId = (req.body?.channelId || '').toString().trim();
      const body = (req.body?.body || '').toString().trim();
      const imageUrl = (req.body?.imageUrl || '').toString().trim() || null;
      const replyToId = (req.body?.replyToId || '').toString().trim() || null;
      const replyToNickname = (req.body?.replyToNickname || '').toString().trim() || null;
      const replyToSnippet = (req.body?.replyToSnippet || '').toString().trim().slice(0, 120) || null;

      if (!channelId || (!body && !imageUrl)) {
        return res.status(400).json({ error: 'Message text or image required.' });
      }
      const chRows = await sql`SELECT * FROM twist_channels WHERE id = ${channelId}`;
      if (chRows.length === 0) return res.status(404).json({ error: 'Channel not found.' });
      const ch = chRows[0];

      if (!ch.is_dm && !ch.is_group && !roleAtLeast(user.role, ch.min_post_role)) {
        return res.status(403).json({ error: 'You can only view and react in this channel.' });
      }

      const id = generateId('msg');
      await sql`
        INSERT INTO twist_messages (id, channel_id, sender_id, body, image_url, reply_to_id, reply_to_nickname, reply_to_snippet)
        VALUES (${id}, ${channelId}, ${user.id}, ${body}, ${imageUrl}, ${replyToId}, ${replyToNickname}, ${replyToSnippet})
      `;
      const rows = await sql`
        SELECT m.*, (m.created_at + INTERVAL '7 days') AS expires_at,
               u.nickname AS sender_nickname, u.username AS sender_username,
               u.role AS sender_role, u.avatar_url AS sender_avatar_url,
               u.player_class AS sender_class
        FROM twist_messages m
        JOIN twist_users u ON u.id = m.sender_id
        WHERE m.id = ${id}
      `;
      return res.status(201).json({ message: rows[0] });
    }

    // PUT: react, pin, modRemove (Officer/Founder), founderConfirmDelete, founderRetrieve
    if (req.method === 'PUT') {
      const messageId = (req.body?.messageId || '').toString().trim();
      const action = (req.body?.action || '').toString();
      if (!messageId) return res.status(400).json({ error: 'Missing messageId.' });

      const rows = await sql`SELECT * FROM twist_messages WHERE id = ${messageId}`;
      if (rows.length === 0) return res.status(404).json({ error: 'Message not found.' });
      const msg = rows[0];

      if (action === 'pin') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can pin messages.' });
        }
        const nextPinned = !msg.is_pinned;
        await sql`UPDATE twist_messages SET is_pinned = ${nextPinned} WHERE id = ${messageId}`;
        return res.status(200).json({ isPinned: nextPinned });
      }

      if (action === 'react') {
        const emoji = (req.body?.emoji || '👍').toString().trim();
        const reactions = { ...(msg.reactions || {}) };
        const users = new Set(Array.isArray(reactions[emoji]) ? reactions[emoji] : []);
        if (users.has(user.id)) users.delete(user.id);
        else users.add(user.id);
        if (users.size === 0) delete reactions[emoji];
        else reactions[emoji] = [...users];

        await sql`
          UPDATE twist_messages
          SET reactions = ${JSON.stringify(reactions)}::jsonb
          WHERE id = ${messageId}
        `;
        return res.status(200).json({ reactions });
      }

      // Officer / Founder moderated removal -> hides from all, warns author, notifies Founder for verification
      if (action === 'modRemove') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can remove others messages.' });
        }
        const reasonTitle = (req.body?.reasonTitle || '').toString().trim().slice(0, 100);
        const reasonDesc = (req.body?.reasonDesc || '').toString().trim().slice(0, 400);
        if (!reasonTitle) {
          return res.status(400).json({ error: 'Reason title is required.' });
        }

        await sql`
          UPDATE twist_messages
          SET moderation_status = 'pending_delete',
              deleted_by = ${user.id},
              deleted_by_nickname = ${user.nickname},
              delete_reason_title = ${reasonTitle},
              delete_reason_desc = ${reasonDesc},
              deleted_at = NOW()
          WHERE id = ${messageId}
        `;

        const warnId = generateId('warn');
        await sql`
          INSERT INTO twist_warnings (id, user_id, message_id, moderator_id, moderator_nickname, title, description)
          VALUES (${warnId}, ${msg.sender_id}, ${messageId}, ${user.id}, ${user.nickname}, ${reasonTitle}, ${reasonDesc})
        `;
        return res.status(200).json({ ok: true, status: 'pending_delete', warningId: warnId });
      }

      // Founder verifies deletion permanently
      if (action === 'founderConfirmDelete') {
        if (user.role !== 'founder') {
          return res.status(403).json({ error: 'Only Founder can confirm permanent deletion.' });
        }
        if (msg.image_url && msg.image_url.startsWith('https://') && process.env.BLOB_READ_WRITE_TOKEN) {
          try { await del([msg.image_url]); } catch {}
        }
        await sql`DELETE FROM twist_messages WHERE id = ${messageId}`;
        return res.status(200).json({ ok: true, confirmed: true });
      }

      // Founder retrieves & returns message to channel (and revokes warning)
      if (action === 'founderRetrieve') {
        if (user.role !== 'founder') {
          return res.status(403).json({ error: 'Only Founder can retrieve removed messages.' });
        }
        await sql`
          UPDATE twist_messages
          SET moderation_status = 'active',
              deleted_by = NULL,
              deleted_by_nickname = NULL,
              delete_reason_title = NULL,
              delete_reason_desc = NULL,
              deleted_at = NULL
          WHERE id = ${messageId}
        `;
        await sql`DELETE FROM twist_warnings WHERE message_id = ${messageId}`;
        return res.status(200).json({ ok: true, retrieved: true });
      }

      return res.status(400).json({ error: 'Invalid action.' });
    }

    // DELETE: user unsends their own message
    if (req.method === 'DELETE') {
      const messageId = (req.query?.messageId || req.body?.messageId || '').toString().trim();
      if (!messageId) return res.status(400).json({ error: 'Missing messageId.' });
      const rows = await sql`SELECT id, sender_id, image_url FROM twist_messages WHERE id = ${messageId}`;
      if (rows.length === 0) return res.status(404).json({ error: 'Message not found.' });
      if (rows[0].sender_id !== user.id) {
        return res.status(403).json({ error: 'You can only unsend your own messages.' });
      }
      if (rows[0].image_url && rows[0].image_url.startsWith('https://') && process.env.BLOB_READ_WRITE_TOKEN) {
        try { await del([rows[0].image_url]); } catch {}
      }
      await sql`DELETE FROM twist_messages WHERE id = ${messageId}`;
      return res.status(200).json({ ok: true, unsent: messageId });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
