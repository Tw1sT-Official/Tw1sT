import { del, list } from '@vercel/blob';
import { getDb, ensureSchema, enforceAutoRules, generateInviteCode, hashPassword, setCors } from './_db.js';

const VALID_ROLES = new Set(['founder', 'officer', 'veteran', 'member', 'recruit']);

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const expectedUser = (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase();
  const expectedKey = (process.env.ADMIN_KEY || '').trim();
  if (!expectedKey) {
    return res.status(503).json({ error: 'ADMIN_KEY is not configured in Vercel.' });
  }

  const providedUser = (req.headers['x-admin-user'] || '').toString().trim().toLowerCase();
  const providedKey = (req.headers['x-admin-key'] || '').toString().trim();
  if (!providedUser || providedUser !== expectedUser || !providedKey || providedKey !== expectedKey) {
    return res.status(401).json({ error: 'Invalid admin username or password.' });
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
        SELECT id, username, nickname, role, is_locked, trial_ends_at, created_at, membership_data
        FROM twist_users
        ORDER BY created_at DESC
      `;
      const applications = await sql`
        SELECT id, ign, games, contact, message, answers, form_snapshot, status, invite_code, created_at
        FROM twist_applications
        ORDER BY created_at DESC
        LIMIT 200
      `;
      const formRows = await sql`
        SELECT title, description, questions, updated_at
        FROM twist_form_config
        WHERE id = 'default'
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
        applications,
        formConfig: formRows[0] || { title: 'Tw1sT Membership Application', description: '', questions: [] },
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

      if (action === 'cleanData') {
        await sql`DELETE FROM twist_messages`;
        await sql`DELETE FROM twist_polls`;
        await sql`DELETE FROM twist_apps`;
        await sql`DELETE FROM twist_alerts`;
        await sql`DELETE FROM twist_applications`;
        await sql`DELETE FROM twist_invites`;
        await sql`DELETE FROM twist_recruit_votes`;
        await sql`DELETE FROM twist_user_groups`;
        await sql`DELETE FROM twist_channel_members`;
        await sql`DELETE FROM twist_channels WHERE is_dm = TRUE OR is_group = TRUE`;

        let blobsDeleted = 0;
        if (process.env.BLOB_READ_WRITE_TOKEN) {
          try {
            let cursor;
            do {
              const page = await list({ cursor, limit: 1000 });
              const urls = page.blobs.map((b) => b.url).filter(Boolean);
              if (urls.length > 0) {
                await del(urls);
                blobsDeleted += urls.length;
              }
              cursor = page.hasMore ? page.cursor : undefined;
            } while (cursor);
          } catch {
            // Ignore blob cleanup errors if store is already empty
          }
        }
        return res.status(200).json({ ok: true, cleaned: true, blobsDeleted });
      }

      if (action === 'saveForm') {
        const VALID_TYPES = new Set(['short_text', 'paragraph', 'date', 'multiple_choice', 'checkboxes', 'dropdown']);
        const title = (req.body?.title || 'Tw1sT Membership Application').toString().trim().slice(0, 120);
        const description = (req.body?.description || '').toString().trim().slice(0, 400);
        const rawQs = Array.isArray(req.body?.questions) ? req.body.questions : [];
        if (rawQs.length === 0) {
          return res.status(400).json({ error: 'Form must have at least 1 question.' });
        }
        const cleaned = rawQs.slice(0, 40).map((q, idx) => {
          const type = VALID_TYPES.has(q?.type) ? q.type : 'short_text';
          const id = (q?.id || `q_${Date.now()}_${idx}`).toString().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || `q_${idx}`;
          const label = (q?.label || `Question ${idx + 1}`).toString().trim().slice(0, 160);
          const placeholder = (q?.placeholder || '').toString().trim().slice(0, 160);
          const required = Boolean(q?.required);
          const options = Array.isArray(q?.options)
            ? q.options.map((o) => String(o || '').trim()).filter(Boolean).slice(0, 30)
            : [];
          return { id, label, type, required, placeholder, options };
        });
        await sql`
          INSERT INTO twist_form_config (id, title, description, questions, updated_at)
          VALUES ('default', ${title}, ${description}, ${JSON.stringify(cleaned)}::jsonb, NOW())
          ON CONFLICT (id) DO UPDATE
          SET title = EXCLUDED.title,
              description = EXCLUDED.description,
              questions = EXCLUDED.questions,
              updated_at = NOW()
        `;
        return res.status(200).json({ ok: true, formConfig: { title, description, questions: cleaned } });
      }

      if (action === 'declineApplication') {
        const appId = (req.body?.applicationId || '').toString().trim();
        if (!appId) return res.status(400).json({ error: 'Missing applicationId.' });
        await sql`UPDATE twist_applications SET status = 'declined' WHERE id = ${appId}`;
        return res.status(200).json({ ok: true });
      }

      if (action === 'approveApplication') {
        const appId = (req.body?.applicationId || '').toString().trim();
        if (!appId) return res.status(400).json({ error: 'Missing applicationId.' });
        const code = generateInviteCode();
        const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        await sql`INSERT INTO twist_invites (code, expires_at) VALUES (${code}, ${expiresAt}) ON CONFLICT DO NOTHING`;
        await sql`
          UPDATE twist_applications
          SET status = 'approved', invite_code = ${code}
          WHERE id = ${appId}
        `;
        return res.status(200).json({ ok: true, inviteCode: code });
      }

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
      const targetAppId = (req.query?.applicationId || req.body?.applicationId || '').toString().trim();
      if (targetAppId) {
        await sql`DELETE FROM twist_applications WHERE id = ${targetAppId}`;
        return res.status(200).json({ removedApplication: targetAppId });
      }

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
