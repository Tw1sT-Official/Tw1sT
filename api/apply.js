import { getDb, ensureSchema, generateId, setCors } from './_db.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const ign = (req.body?.ign || '').toString().trim();
    const games = (req.body?.games || '').toString().trim();
    const contact = (req.body?.contact || '').toString().trim();
    const message = (req.body?.message || '').toString().trim();

    if (ign.length < 2 || ign.length > 40) {
      return res.status(400).json({ error: 'IGN / Nickname must be 2–40 characters.' });
    }
    if (!games) {
      return res.status(400).json({ error: 'Please enter the game(s) you play.' });
    }
    if (!contact) {
      return res.status(400).json({ error: 'Please provide a contact (Discord / Messenger / Email).' });
    }

    const sql = getDb();
    await ensureSchema(sql);

    const id = generateId('app');
    await sql`
      INSERT INTO twist_applications (id, ign, games, contact, message)
      VALUES (${id}, ${ign}, ${games}, ${contact}, ${message})
    `;

    return res.status(201).json({ ok: true, id });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
