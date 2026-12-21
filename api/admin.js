import { list } from '@vercel/blob';
import { getDb, ensureSchema, enforceAutoRules, generateInviteCode, hashPassword, setCors } from './_db.js';

const VALID_ROLES = new Set(['founder', 'officer', 'veteran', 'member', 'recruit']);

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const expectedKey = (process.env.ADMIN_KEY || '').trim();
  if (!expectedKey) {
    return res.status(503).json({ error: 'ADMIN_KEY is not configured in Vercel.' });
  }

  const providedKey = (req.headers['x-admin-key'] || '').toString().trim();
  if (!providedKey || providedKey !== expectedKey) {
    return res.status(401).json({ error: 'Invalid admin password.' });
  }

  try {
    const sql = getDb();
    await ensureSchema(sql);
    await enforceAutoRules(sql);

    if (req.method === 'GET') {
      const invites = await sql`
        SELECT i.code, i.used_by, i.used_at, i.created_at, i.expires_at,
               u.nickname AS claimed_nickname, u.username AS claimed_username,
               (i.used_by IS NULL AND i.expires_at IS NOT NULL AND i.expires_at < NOW()) AS is_expired
        FROM twist_invites i
        LEFT JOIN twist_users u ON u.id = i.used_by
        ORDER BY i.created_at DESC
        LIMIT 100
      `;
      const users = await sql`
        SELECT id, username, nickname, role, is_locked, trial_ends_at, created_at
        FROM twist_users
        ORDER BY created_at DESC
      `;
      const sizeRows = await sql`SELECT pg_database_size(current_database())::bigint AS bytes`;
      const countRows = await sql`
        SELECT
          (SELECT COUNT(*)::int FROM twist_users) AS users,
          (SELECT COUNT(*)::int FROM twist_channels) AS channels,
          (SELECT COUNT(*)::int FROM twist_messages) AS messages,
          (SELECT COUNT(*)::int FROM twist_polls) AS polls,
          (SELECT COUNT(*)::int FROM twist_apps) AS apps,
          (SELECT COUNT(*)::int FROM twist_alerts) AS alerts
      `;

      let blobStorage = null;
      if (process.env.BLOB_READ_WRITE_TOKEN) {
        try {
          let blobBytes = 0;
          let blobCount = 0;
          let cursor;
          do {
            const page = await list({ cursor, limit: 1000 });
            for (const b of page.blobs) {
              blobBytes += Number(b.size || 0);
              blobCount += 1;
            }
            cursor = page.hasMore ? page.cursor : undefined;
          } while (cursor);
          blobStorage = {
            usedBytes: blobBytes,
            limitBytes: 1024 * 1024 * 1024,
            fileCount: blobCount,
          };
        } catch {
          blobStorage = null;
        }
      }

      return res.status(200).json({
        invites,
        users,
        storage: {
          usedBytes: Number(sizeRows[0]?.bytes || 0),
          limitBytes: 512 * 1024 * 1024,
          counts: countRows[0] || {},
          blob: blobStorage,
        },
      });
    }

    if (req.method === 'POST') {
      const expiryHours = Number(req.body?.expiryHours ?? 24);
      const code = generateInviteCode();
      const expiresAt =
        Number.isFinite(expiryHours) && expiryHours > 0
          ? new Date(Date.now() + expiryHours * 3600 * 1000).toISOString()
          : null;
      await sql`
        INSERT INTO twist_invites (code, expires_at)
        VALUES (${code}, ${expiresAt})
        ON CONFLICT DO NOTHING
      `;
      return res.status(201).json({ created: [code] });
    }

    if (req.method === 'PUT') {
      const action = (req.body?.action || '').toString();
      const userId = (req.body?.userId || '').toString().trim();
      if (!userId) return res.status(400).json({ error: 'Missing userId.' });

      if (action === 'resetPassword') {
        const pwHash = hashPassword('123456');
        const updated = await sql`
          UPDATE twist_users SET password_hash = ${pwHash}
          WHERE id = ${userId}
          RETURNING id, username
        `;
        if (updated.length === 0) return res.status(404).json({ error: 'User not found.' });
        return res.status(200).json({ reset: updated[0] });
      }

      if (action === 'setRole') {
        const role = (req.body?.role || '').toString().toLowerCase();
        if (!VALID_ROLES.has(role)) return res.status(400).json({ error: 'Invalid role.' });
        const updated = await sql`
          UPDATE twist_users
          SET role = ${role},
              is_locked = FALSE,
              member_since = CASE WHEN ${role} IN ('member','veteran','officer','founder') THEN COALESCE(member_since, NOW()) ELSE member_since END
          WHERE id = ${userId}
          RETURNING id, username, role
        `;
        if (updated.length === 0) return res.status(404).json({ error: 'User not found.' });
        return res.status(200).json({ updated: updated[0] });
      }

      return res.status(400).json({ error: 'Invalid action.' });
    }

    if (req.method === 'DELETE') {
      const targetUserId = (req.query?.userId || req.body?.userId || '').toString().trim();
      if (targetUserId) {
        const deleted = await sql`DELETE FROM twist_users WHERE id = ${targetUserId} RETURNING id, username`;
        if (deleted.length === 0) return res.status(404).json({ error: 'User not found.' });
        return res.status(200).json({ removedUser: deleted[0] });
      }

      const code = (req.query?.code || req.body?.code || '').toString().trim().toUpperCase();
      if (!code) return res.status(400).json({ error: 'Missing code or userId.' });
      const deleted = await sql`DELETE FROM twist_invites WHERE code = ${code} RETURNING code`;
      if (deleted.length === 0) return res.status(404).json({ error: 'Code not found.' });
      return res.status(200).json({ removedCode: code });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
