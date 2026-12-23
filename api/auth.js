import {
  getDb,
  ensureSchema,
  enforceAutoRules,
  generateId,
  generateInviteCode,
  hashPassword,
  verifyPassword,
  signToken,
  getAuthedUser,
  roleAtLeast,
  setCors,
} from './_db.js';

const VALID_ROLES = new Set(['recruit', 'member', 'officer', 'founder']);

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const sql = getDb();
    await ensureSchema(sql);

    if (req.method === 'GET') {
      const user = await getAuthedUser(sql, req);
      if (!user) return res.status(401).json({ error: 'Unauthorized' });

      const isFounder = user.role === 'founder';
      const roster = isFounder
        ? await sql`
            SELECT id, username, nickname, role, presence, bio, game_ids,
                   avatar_url, player_class, profile_completed, timeout_until,
                   trial_ends_at, member_since, is_locked, created_at, membership_data
            FROM twist_users
            ORDER BY LOWER(nickname) ASC
          `
        : await sql`
            SELECT id, username, nickname, role, presence, bio, game_ids,
                   avatar_url, player_class, profile_completed, timeout_until,
                   trial_ends_at, member_since, is_locked, created_at
            FROM twist_users
            ORDER BY LOWER(nickname) ASC
          `;

      const myGroups = await sql`SELECT group_id FROM twist_user_groups WHERE user_id = ${user.id}`;
      const warnings = await sql`
        SELECT id, message_id, moderator_nickname, title, description, acknowledged, created_at
        FROM twist_warnings
        WHERE user_id = ${user.id} AND acknowledged = FALSE
        ORDER BY created_at DESC
        LIMIT 20
      `;

      let pendingModReviews = [];
      if (isFounder) {
        pendingModReviews = await sql`
          SELECT m.id, m.channel_id, c.name AS channel_name, m.sender_id,
                 u.nickname AS sender_nickname, u.role AS sender_role,
                 m.body, m.image_url, m.deleted_by, m.deleted_by_nickname,
                 m.delete_reason_title, m.delete_reason_desc, m.deleted_at, m.created_at
          FROM twist_messages m
          JOIN twist_users u ON u.id = m.sender_id
          LEFT JOIN twist_channels c ON c.id = m.channel_id
          WHERE m.moderation_status = 'pending_delete'
          ORDER BY m.deleted_at DESC
          LIMIT 50
        `;
      }

      return res.status(200).json({
        user,
        roster,
        joinedGroupIds: myGroups.map((r) => r.group_id),
        warnings,
        pendingModReviews,
      });
    }

    if (req.method === 'PUT') {
      const user = await getAuthedUser(sql, req);
      if (!user) return res.status(401).json({ error: 'Unauthorized' });

      const action = (req.body?.action || '').toString();

      // Dismiss a warning notice
      if (action === 'ackWarning') {
        const warningId = (req.body?.warningId || '').toString().trim();
        if (!warningId) return res.status(400).json({ error: 'Missing warningId.' });
        await sql`UPDATE twist_warnings SET acknowledged = TRUE WHERE id = ${warningId} AND user_id = ${user.id}`;
        return res.status(200).json({ ok: true });
      }

      // Officer / Founder: Timeout user
      if (action === 'timeoutUser') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can timeout users.' });
        }
        const targetId = (req.body?.userId || '').toString().trim();
        const minutes = Number(req.body?.minutes ?? 0);
        if (!targetId) return res.status(400).json({ error: 'Missing userId.' });
        const targetRows = await sql`SELECT id, role FROM twist_users WHERE id = ${targetId}`;
        if (targetRows.length === 0) return res.status(404).json({ error: 'User not found.' });
        if (roleAtLeast(targetRows[0].role, user.role) && user.role !== 'founder') {
          return res.status(403).json({ error: 'Cannot timeout a user with equal or higher role.' });
        }
        const until = minutes > 0 ? new Date(Date.now() + minutes * 60 * 1000).toISOString() : null;
        await sql`UPDATE twist_users SET timeout_until = ${until} WHERE id = ${targetId}`;
        return res.status(200).json({ ok: true, timeoutUntil: until });
      }

      // Officer / Founder: Update user role
      if (action === 'setUserRole') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can update roles.' });
        }
        const targetId = (req.body?.userId || '').toString().trim();
        const nextRole = (req.body?.role || '').toString().trim().toLowerCase();
        if (!targetId || !VALID_ROLES.has(nextRole)) {
          return res.status(400).json({ error: 'Invalid userId or role.' });
        }
        if (nextRole === 'founder' && user.role !== 'founder') {
          return res.status(403).json({ error: 'Only Founder can assign Founder role.' });
        }
        if (nextRole === 'officer' && user.role !== 'founder') {
          return res.status(403).json({ error: 'Only Founder can assign Officer role.' });
        }
        await sql`
          UPDATE twist_users
          SET role = ${nextRole},
              is_locked = FALSE,
              member_since = CASE WHEN ${nextRole} IN ('member','officer','founder') THEN COALESCE(member_since, NOW()) ELSE member_since END
          WHERE id = ${targetId}
        `;
        return res.status(200).json({ ok: true, role: nextRole });
      }

      // Officer / Founder: Generate 6-char invite code inside Manage tab
      if (action === 'generateInvite') {
        if (!roleAtLeast(user.role, 'officer')) {
          return res.status(403).json({ error: 'Only Officers and Founder can generate invites.' });
        }
        const code = generateInviteCode();
        const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        await sql`INSERT INTO twist_invites (code, expires_at) VALUES (${code}, ${expiresAt}) ON CONFLICT DO NOTHING`;
        return res.status(201).json({ ok: true, code, expiresAt });
      }

      const curRows = await sql`SELECT * FROM twist_users WHERE id = ${user.id}`;
      const cur = curRows[0];

      const nextUsername =
        req.body?.username !== undefined
          ? req.body.username.toString().trim().toLowerCase()
          : cur.username;
      const nextNickname =
        req.body?.nickname !== undefined
          ? req.body.nickname.toString().trim()
          : cur.nickname;
      const nextBio = req.body?.bio !== undefined ? req.body.bio.toString().trim() : cur.bio;
      const nextPresence =
        req.body?.presence !== undefined ? req.body.presence.toString().trim() : cur.presence;
      const nextAvatarUrl =
        req.body?.avatarUrl !== undefined ? req.body.avatarUrl.toString().trim() : (cur.avatar_url || '');
      const nextPlayerClass =
        req.body?.playerClass !== undefined ? req.body.playerClass.toString().trim().slice(0, 32) : (cur.player_class || '');
      const nextProfileCompleted =
        req.body?.profileCompleted !== undefined ? Boolean(req.body.profileCompleted) : Boolean(cur.profile_completed);
      const nextGameIds =
        req.body?.gameIds !== undefined && typeof req.body.gameIds === 'object'
          ? req.body.gameIds
          : cur.game_ids;
      const currentPassword = (req.body?.currentPassword || '').toString();
      const newPassword = (req.body?.newPassword || '').toString();

      if (!/^[a-z0-9_.-]{3,24}$/.test(nextUsername)) {
        return res.status(400).json({ error: 'Username must be 3–24 characters.' });
      }
      if (nextNickname.length < 2 || nextNickname.length > 32) {
        return res.status(400).json({ error: 'Nickname must be 2–32 characters.' });
      }

      if (nextUsername !== cur.username) {
        const dup = await sql`SELECT id FROM twist_users WHERE username = ${nextUsername} AND id <> ${user.id}`;
        if (dup.length > 0) return res.status(409).json({ error: 'Username already taken.' });
      }

      let nextPwHash = cur.password_hash;
      if (newPassword.length > 0) {
        if (!currentPassword || !verifyPassword(currentPassword, cur.password_hash)) {
          return res.status(403).json({ error: 'Current password is incorrect.' });
        }
        if (newPassword.length < 6) {
          return res.status(400).json({ error: 'New password must be at least 6 characters.' });
        }
        nextPwHash = hashPassword(newPassword);
      }

      const updated = await sql`
        UPDATE twist_users
        SET username = ${nextUsername}, nickname = ${nextNickname}, bio = ${nextBio},
            presence = ${nextPresence}, avatar_url = ${nextAvatarUrl},
            player_class = ${nextPlayerClass}, profile_completed = ${nextProfileCompleted},
            game_ids = ${JSON.stringify(nextGameIds)}::jsonb,
            password_hash = ${nextPwHash}
        WHERE id = ${user.id}
        RETURNING id, username, nickname, role, presence, bio, game_ids,
                  avatar_url, player_class, profile_completed, timeout_until,
                  trial_ends_at, member_since, is_locked, created_at
      `;
      const token = signToken(updated[0]);
      return res.status(200).json({ user: updated[0], token });
    }

    if (req.method === 'DELETE') {
      const user = await getAuthedUser(sql, req);
      if (!user) return res.status(401).json({ error: 'Unauthorized' });

      const password = (req.body?.password || '').toString();
      const rows = await sql`SELECT password_hash FROM twist_users WHERE id = ${user.id}`;
      if (!password || !verifyPassword(password, rows[0].password_hash)) {
        return res.status(403).json({ error: 'Password is incorrect.' });
      }
      await sql`DELETE FROM twist_users WHERE id = ${user.id}`;
      return res.status(200).json({ deleted: user.id });
    }

    if (req.method === 'POST') {
      await enforceAutoRules(sql);
      const action = (req.query?.action || req.body?.action || 'login').toString().toLowerCase();
      const rawUsername = (req.body?.username || '').toString().trim().toLowerCase();
      const password = (req.body?.password || '').toString();

      if (action === 'register') {
        const nickname = (req.body?.nickname || '').toString().trim();
        const inviteCode = (req.body?.inviteCode || '').toString().trim().toUpperCase();

        if (!/^[a-z0-9_.-]{3,24}$/.test(rawUsername)) {
          return res.status(400).json({ error: 'Username must be 3–24 characters.' });
        }
        if (nickname.length < 2 || nickname.length > 32) {
          return res.status(400).json({ error: 'Nickname must be 2–32 characters.' });
        }
        if (password.length < 6) {
          return res.status(400).json({ error: 'Password must be at least 6 characters.' });
        }
        if (!inviteCode) {
          return res.status(403).json({ error: 'Invite code required.' });
        }

        const invRows = await sql`
          SELECT code, used_by, (expires_at IS NOT NULL AND expires_at < NOW()) AS is_expired
          FROM twist_invites
          WHERE code = ${inviteCode}
        `;
        if (invRows.length === 0 || invRows[0].used_by !== null) {
          return res.status(403).json({ error: 'Invalid or already used invite code.' });
        }
        if (invRows[0].is_expired) {
          return res.status(403).json({ error: 'Invite code expired.' });
        }

        const existing = await sql`SELECT id FROM twist_users WHERE username = ${rawUsername}`;
        if (existing.length > 0) return res.status(409).json({ error: 'Username already taken.' });

        const userCountRows = await sql`SELECT COUNT(*)::int AS c FROM twist_users`;
        const isFirstUser = (userCountRows[0]?.c || 0) === 0;
        const role = isFirstUser ? 'founder' : 'recruit';

        const userId = generateId('u');
        const pwHash = hashPassword(password);

        const claimed = await sql`
          UPDATE twist_invites
          SET used_by = ${userId}, used_at = NOW()
          WHERE code = ${inviteCode}
            AND used_by IS NULL
            AND (expires_at IS NULL OR expires_at > NOW())
          RETURNING code
        `;
        if (claimed.length === 0) {
          return res.status(403).json({ error: 'Invite code already claimed or expired.' });
        }

        let membershipData = {};
        const appRows = await sql`
          SELECT id, ign, games, contact, message, answers, form_snapshot, created_at
          FROM twist_applications
          WHERE invite_code = ${inviteCode}
          ORDER BY created_at DESC
          LIMIT 1
        `;
        if (appRows.length > 0) {
          const app = appRows[0];
          const snap = Array.isArray(app.form_snapshot) ? app.form_snapshot : [];
          const ans = app.answers && typeof app.answers === 'object' ? app.answers : {};
          const fields = snap.length > 0
            ? snap.map((q) => ({ id: q.id, label: q.label, type: q.type, value: ans[q.id] ?? '' }))
            : Object.entries(ans).map(([k, v]) => ({ id: k, label: k, type: 'short_text', value: v }));
          membershipData = {
            applicationId: app.id,
            appliedAt: app.created_at,
            inviteCode,
            ign: app.ign,
            fields,
          };
        }

        const inserted = await sql`
          INSERT INTO twist_users (id, username, nickname, password_hash, role, trial_ends_at, member_since, membership_data, profile_completed)
          VALUES (
            ${userId}, ${rawUsername}, ${nickname}, ${pwHash}, ${role},
            ${isFirstUser ? null : new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString()},
            ${isFirstUser ? new Date().toISOString() : null},
            ${JSON.stringify(membershipData)}::jsonb,
            FALSE
          )
          RETURNING id, username, nickname, role, presence, bio, game_ids,
                    avatar_url, player_class, profile_completed, timeout_until,
                    trial_ends_at, member_since, is_locked, created_at
        `;
        const token = signToken(inserted[0]);
        return res.status(201).json({ token, user: inserted[0] });
      }

      if (!rawUsername || !password) {
        return res.status(400).json({ error: 'Username and password required.' });
      }
      const rows = await sql`SELECT * FROM twist_users WHERE username = ${rawUsername}`;
      if (rows.length === 0 || !verifyPassword(password, rows[0].password_hash)) {
        return res.status(401).json({ error: 'Invalid username or password.' });
      }
      const u = rows[0];
      const safeUser = {
        id: u.id,
        username: u.username,
        nickname: u.nickname,
        role: u.role,
        presence: u.presence,
        bio: u.bio,
        game_ids: u.game_ids,
        avatar_url: u.avatar_url || '',
        player_class: u.player_class || '',
        profile_completed: Boolean(u.profile_completed),
        timeout_until: u.timeout_until,
        trial_ends_at: u.trial_ends_at,
        member_since: u.member_since,
        is_locked: u.is_locked,
        created_at: u.created_at,
      };
      const token = signToken(safeUser);
      return res.status(200).json({ token, user: safeUser });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
