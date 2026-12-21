import { getDb, ensureSchema, getAuthedUser, roleAtLeast, setCors } from './_db.js';

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const sql = getDb();
    await ensureSchema(sql);
    const user = await getAuthedUser(sql, req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    // All roles above Member (Veteran, Officer, Founder) can vote & act on Recruits!
    if (!roleAtLeast(user.role, 'veteran')) {
      return res.status(403).json({ error: 'Only Veterans, Officers, and Founder can review Recruits.' });
    }

    if (req.method === 'GET') {
      const recruits = await sql`
        SELECT id, username, nickname, is_locked, trial_ends_at, created_at
        FROM twist_users
        WHERE role = 'recruit'
        ORDER BY is_locked DESC, created_at ASC
      `;
      const votes = await sql`SELECT recruit_id, voter_id, choice FROM twist_recruit_votes`;
      const eligibleRows = await sql`SELECT COUNT(*)::int AS c FROM twist_users WHERE role IN ('veteran','officer','founder')`;
      const eligibleCount = Math.max(1, eligibleRows[0]?.c || 1);

      const enriched = recruits.map((r) => {
        const rv = votes.filter((v) => v.recruit_id === r.id);
        const mine = rv.find((v) => v.voter_id === user.id)?.choice || 'none';
        return {
          ...r,
          promoteVotes: rv.filter((v) => v.choice === 'promote').length,
          removeVotes: rv.filter((v) => v.choice === 'remove').length,
          totalEligible: eligibleCount,
          myVote: mine,
        };
      });
      return res.status(200).json({ recruits: enriched });
    }

    // POST: cast Day-1..Day-30 vote OR execute Promote / Extend / Remove
    if (req.method === 'POST') {
      const recruitId = (req.body?.recruitId || '').toString().trim();
      const action = (req.body?.action || 'vote').toString().toLowerCase();
      if (!recruitId) return res.status(400).json({ error: 'Missing recruitId.' });

      if (action === 'vote') {
        const choice = (req.body?.choice || '').toString().toLowerCase();
        if (choice !== 'promote' && choice !== 'remove') {
          return res.status(400).json({ error: 'Vote must be promote or remove.' });
        }
        await sql`
          INSERT INTO twist_recruit_votes (recruit_id, voter_id, choice, updated_at)
          VALUES (${recruitId}, ${user.id}, ${choice}, NOW())
          ON CONFLICT (recruit_id, voter_id) DO UPDATE SET choice = EXCLUDED.choice, updated_at = NOW()
        `;
        return res.status(200).json({ ok: true });
      }

      if (action === 'promote') {
        await sql`
          UPDATE twist_users
          SET role = 'member', is_locked = FALSE, trial_ends_at = NULL, member_since = NOW()
          WHERE id = ${recruitId} AND role = 'recruit'
        `;
        await sql`DELETE FROM twist_recruit_votes WHERE recruit_id = ${recruitId}`;
        return res.status(200).json({ ok: true, status: 'promoted' });
      }

      if (action === 'extend') {
        const extraDays = Math.max(1, Math.min(60, Number(req.body?.days || 15)));
        const nextEnd = new Date(Date.now() + extraDays * 24 * 3600 * 1000).toISOString();
        await sql`
          UPDATE twist_users
          SET is_locked = FALSE, trial_ends_at = ${nextEnd}
          WHERE id = ${recruitId} AND role = 'recruit'
        `;
        return res.status(200).json({ ok: true, status: 'extended', trialEndsAt: nextEnd });
      }

      if (action === 'remove') {
        await sql`DELETE FROM twist_users WHERE id = ${recruitId} AND role = 'recruit'`;
        return res.status(200).json({ ok: true, status: 'removed' });
      }

      return res.status(400).json({ error: 'Invalid recruit action.' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
