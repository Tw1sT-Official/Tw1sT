import { put } from '@vercel/blob';
import { getDb, ensureSchema, generateId, getAuthedUser, roleAtLeast, setCors } from './_db.js';

const MAX_BYTES = 4 * 1024 * 1024;

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const sql = getDb();
    await ensureSchema(sql);
    const user = await getAuthedUser(sql, req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (user.is_locked) return res.status(403).json({ error: 'Account locked pending trial review.' });

    const resource = (req.query?.resource || req.body?.resource || 'apps').toString().toLowerCase();

    // 1. Dedicated Tw1sT Blob Image Upload (1 GB Vercel Blob)
    if (resource === 'upload' && req.method === 'POST') {
      if (!process.env.BLOB_READ_WRITE_TOKEN) {
        return res.status(503).json({ error: 'Connect a dedicated Vercel Blob store in Vercel Storage.' });
      }
      const { dataBase64, contentType = 'image/jpeg' } = req.body || {};
      if (!dataBase64 || !contentType.startsWith('image/')) {
        return res.status(400).json({ error: 'Valid image data required.' });
      }
      const buf = Buffer.from(dataBase64, 'base64');
      if (buf.length === 0 || buf.length > MAX_BYTES) {
        return res.status(400).json({ error: 'Image must be under 4 MB.' });
      }
      const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
      const blob = await put(`twist/media/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`, buf, {
        access: 'public',
        contentType,
        addRandomSuffix: true,
      });
      return res.status(201).json({ url: blob.url });
    }

    // Recruits cannot view Apps or Team Alerts
    if (user.role === 'recruit') {
      return res.status(403).json({ error: 'Available after Recruit promotion.' });
    }

    // 2. Apps & Games Vault
    if (resource === 'apps') {
      if (req.method === 'GET') {
        const apps = await sql`SELECT * FROM twist_apps ORDER BY updated_at DESC`;
        return res.status(200).json({ apps });
      }
      if (req.method === 'POST') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can publish apps.' });
        }
        const id = generateId('app');
        await sql`
          INSERT INTO twist_apps (id, name, category, version, description, changelog, download_url)
          VALUES (
            ${id}, ${(req.body?.name || '').toString().trim()},
            ${(req.body?.category || 'app').toString()},
            ${(req.body?.version || 'v0.1').toString().trim()},
            ${(req.body?.description || '').toString().trim()},
            ${(req.body?.changelog || '').toString().trim()},
            ${(req.body?.downloadUrl || '').toString().trim()}
          )
        `;
        return res.status(201).json({ id });
      }
    }

    // 3. Team Alerts & Events
    if (resource === 'alerts') {
      if (req.method === 'GET') {
        const alerts = await sql`
          SELECT a.*, COALESCE(u.nickname, 'Tw1sT') AS author_nickname
          FROM twist_alerts a
          LEFT JOIN twist_users u ON u.id = a.author_id
          ORDER BY a.is_pinned DESC, a.created_at DESC
        `;
        return res.status(200).json({ alerts });
      }
      if (req.method === 'POST') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can post alerts.' });
        }
        const id = generateId('al');
        await sql`
          INSERT INTO twist_alerts (id, type, title, body, author_id, event_schedule, is_pinned)
          VALUES (
            ${id}, ${(req.body?.type || 'update').toString()},
            ${(req.body?.title || '').toString().trim()},
            ${(req.body?.body || '').toString().trim()},
            ${user.id},
            ${(req.body?.eventSchedule || '').toString().trim() || null},
            ${req.body?.isPinned === true}
          )
        `;
        return res.status(201).json({ id });
      }
      if (req.method === 'PUT') {
        const alertId = (req.body?.alertId || '').toString().trim();
        const choice = (req.body?.rsvp || 'none').toString();
        const rows = await sql`SELECT rsvps FROM twist_alerts WHERE id = ${alertId}`;
        if (rows.length === 0) return res.status(404).json({ error: 'Alert not found.' });
        const rsvps = { ...(rows[0].rsvps || {}) };
        if (choice === 'none') delete rsvps[user.id];
        else rsvps[user.id] = choice;
        await sql`UPDATE twist_alerts SET rsvps = ${JSON.stringify(rsvps)}::jsonb WHERE id = ${alertId}`;
        return res.status(200).json({ rsvps });
      }
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
