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
      return res.status(403).json({ error: 'Polls are for Members and above.' });
    }

    // Auto-delete unpinned polls older than 7 days
    await sql`
      DELETE FROM twist_polls
      WHERE is_pinned = FALSE AND created_at < NOW() - INTERVAL '7 days'
    `;

    if (req.method === 'GET') {
      const polls = await sql`
        SELECT p.*, (p.created_at + INTERVAL '7 days') AS delete_at, u.nickname AS creator_nickname
        FROM twist_polls p
        JOIN twist_users u ON u.id = p.creator_id
        ORDER BY p.is_pinned DESC, p.created_at DESC
      `;
      return res.status(200).json({ polls });
    }

    // POST: Members+ create poll with custom voting duration (1h..168h)
    if (req.method === 'POST') {
      const question = (req.body?.question || '').toString().trim();
      const rawOptions = Array.isArray(req.body?.options) ? req.body.options : [];
      const options = rawOptions.map((o) => String(o).trim()).filter(Boolean).slice(0, 6);
      const durationHours = Math.max(1, Math.min(168, Number(req.body?.durationHours || 24)));

      if (!question || options.length < 2) {
        return res.status(400).json({ error: 'Question and at least 2 options required.' });
      }
      const id = generateId('pl');
      const votingEndsAt = new Date(Date.now() + durationHours * 3600 * 1000).toISOString();

      await sql`
        INSERT INTO twist_polls (id, creator_id, question, options, voting_ends_at)
        VALUES (${id}, ${user.id}, ${question}, ${JSON.stringify(options)}::jsonb, ${votingEndsAt})
      `;
      const rows = await sql`
        SELECT p.*, (p.created_at + INTERVAL '7 days') AS delete_at, u.nickname AS creator_nickname
        FROM twist_polls p JOIN twist_users u ON u.id = p.creator_id
        WHERE p.id = ${id}
      `;
      return res.status(201).json({ poll: rows[0] });
    }

    // PUT: cast vote OR Officer+ pin/unpin poll
    if (req.method === 'PUT') {
      const pollId = (req.body?.pollId || '').toString().trim();
      const action = (req.body?.action || 'vote').toString();
      if (!pollId) return res.status(400).json({ error: 'Missing pollId.' });

      const rows = await sql`SELECT * FROM twist_polls WHERE id = ${pollId}`;
      if (rows.length === 0) return res.status(404).json({ error: 'Poll not found.' });
      const poll = rows[0];

      if (action === 'pin') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can pin polls.' });
        }
        const nextPinned = !poll.is_pinned;
        await sql`UPDATE twist_polls SET is_pinned = ${nextPinned} WHERE id = ${pollId}`;
        return res.status(200).json({ isPinned: nextPinned });
      }

      if (Date.parse(poll.voting_ends_at) <= Date.now()) {
        return res.status(400).json({ error: 'Voting has closed for this poll.' });
      }
      const optionIndex = Number(req.body?.optionIndex);
      if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= (poll.options || []).length) {
        return res.status(400).json({ error: 'Invalid option index.' });
      }
      const votes = { ...(poll.votes || {}) };
      votes[user.id] = optionIndex;
      await sql`UPDATE twist_polls SET votes = ${JSON.stringify(votes)}::jsonb WHERE id = ${pollId}`;
      return res.status(200).json({ votes });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
