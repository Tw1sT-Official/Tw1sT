import { neon } from '@neondatabase/serverless';
import crypto from 'node:crypto';

export const ROLE_RANK = {
  recruit: 1,
  member: 2,
  veteran: 3,
  officer: 4,
  founder: 5,
};

export function roleAtLeast(userRole, minRole) {
  return (ROLE_RANK[userRole] || 0) >= (ROLE_RANK[minRole] || 99);
}

export function getDb() {
  const url =
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    Object.entries(process.env).find(
      ([k, v]) => /(DATABASE_URL|POSTGRES_URL)$/i.test(k) && typeof v === 'string' && v.startsWith('postgres')
    )?.[1];
  if (!url) {
    throw new Error('No Neon Postgres URL found in Vercel Environment Variables. Make sure the Tw1sT Neon store is connected to this project.');
  }
  return neon(url);
}

let schemaReady = false;

export async function ensureSchema(sql) {
  if (schemaReady) return;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      nickname TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'recruit',
      presence TEXT NOT NULL DEFAULT 'online',
      bio TEXT NOT NULL DEFAULT '',
      game_ids JSONB NOT NULL DEFAULT '{}'::jsonb,
      trial_ends_at TIMESTAMPTZ,
      member_since TIMESTAMPTZ,
      is_locked BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_invites (
      code TEXT PRIMARY KEY,
      used_by TEXT,
      used_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_game_groups (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_user_groups (
      user_id TEXT NOT NULL REFERENCES twist_users(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL REFERENCES twist_game_groups(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, group_id)
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_channels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      min_view_role TEXT NOT NULL DEFAULT 'member',
      min_post_role TEXT NOT NULL DEFAULT 'member',
      game_group_id TEXT REFERENCES twist_game_groups(id) ON DELETE SET NULL,
      is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
      is_group BOOLEAN NOT NULL DEFAULT FALSE,
      is_dm BOOLEAN NOT NULL DEFAULT FALSE,
      dm_key TEXT UNIQUE,
      created_by TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_channel_members (
      channel_id TEXT NOT NULL REFERENCES twist_channels(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES twist_users(id) ON DELETE CASCADE,
      PRIMARY KEY (channel_id, user_id)
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES twist_channels(id) ON DELETE CASCADE,
      sender_id TEXT NOT NULL REFERENCES twist_users(id) ON DELETE CASCADE,
      body TEXT NOT NULL DEFAULT '',
      image_url TEXT,
      is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
      reactions JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_polls (
      id TEXT PRIMARY KEY,
      creator_id TEXT NOT NULL REFERENCES twist_users(id) ON DELETE CASCADE,
      question TEXT NOT NULL,
      options JSONB NOT NULL DEFAULT '[]'::jsonb,
      votes JSONB NOT NULL DEFAULT '{}'::jsonb,
      is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
      voting_ends_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_recruit_votes (
      recruit_id TEXT NOT NULL REFERENCES twist_users(id) ON DELETE CASCADE,
      voter_id TEXT NOT NULL REFERENCES twist_users(id) ON DELETE CASCADE,
      choice TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (recruit_id, voter_id)
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_apps (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'app',
      version TEXT NOT NULL DEFAULT 'v0.1',
      description TEXT NOT NULL DEFAULT '',
      changelog TEXT NOT NULL DEFAULT '',
      download_url TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_alerts (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL DEFAULT 'update',
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      author_id TEXT REFERENCES twist_users(id) ON DELETE SET NULL,
      event_schedule TEXT,
      is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
      rsvps JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_applications (
      id TEXT PRIMARY KEY,
      ign TEXT NOT NULL,
      games TEXT NOT NULL DEFAULT '',
      contact TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      answers JSONB NOT NULL DEFAULT '{}'::jsonb,
      form_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL DEFAULT 'pending',
      invite_code TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS twist_form_config (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'Tw1sT Membership Application',
      description TEXT NOT NULL DEFAULT 'Fill out the form below to apply for Tw1sT Team.',
      questions JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  // Safe schema migrations for existing databases
  await sql`ALTER TABLE twist_users ADD COLUMN IF NOT EXISTS membership_data JSONB NOT NULL DEFAULT '{}'::jsonb`;
  await sql`ALTER TABLE twist_applications ADD COLUMN IF NOT EXISTS answers JSONB NOT NULL DEFAULT '{}'::jsonb`;
  await sql`ALTER TABLE twist_applications ADD COLUMN IF NOT EXISTS form_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb`;

  // Seed default application form if empty
  const formRows = await sql`SELECT id FROM twist_form_config WHERE id = 'default'`;
  if (formRows.length === 0) {
    const defaultQuestions = [
      { id: 'q_ign', label: 'IGN / Nickname', type: 'short_text', required: true, placeholder: 'In-game name or alias', options: [] },
      { id: 'q_birthdate', label: 'Birthdate', type: 'date', required: true, placeholder: '', options: [] },
      { id: 'q_location', label: 'Current City / Location', type: 'short_text', required: true, placeholder: 'City, Province / Country', options: [] },
      {
        id: 'q_games',
        label: 'Games Played',
        type: 'checkboxes',
        required: true,
        placeholder: '',
        options: ['League of Legends', 'Valorant', 'Mobile Legends', 'CS2 / FPS', 'Co-op / RPG', 'Other'],
      },
      { id: 'q_contact', label: 'Contact', type: 'short_text', required: true, placeholder: 'Discord / Messenger / Email', options: [] },
      { id: 'q_purpose', label: 'Purpose for Joining Tw1sT', type: 'paragraph', required: true, placeholder: 'Why do you want to join the team?', options: [] },
      { id: 'q_notes', label: 'Playstyle, Availability & Additional Info', type: 'paragraph', required: false, placeholder: 'Main role, rank, schedule, or anything that helps your case', options: [] },
    ];
    await sql`
      INSERT INTO twist_form_config (id, title, description, questions)
      VALUES (
        'default',
        'Tw1sT Membership Application',
        'Complete this form to apply as a Tw1sT Recruit. Your info is saved for membership records.',
        ${JSON.stringify(defaultQuestions)}::jsonb
      )
      ON CONFLICT DO NOTHING
    `;
  }

  // Seed default starter channels & game groups if empty
  const chCount = await sql`SELECT COUNT(*)::int AS c FROM twist_channels WHERE is_dm = FALSE AND is_group = FALSE`;
  if ((chCount[0]?.c || 0) === 0) {
    await sql`
      INSERT INTO twist_channels (id, name, description, min_view_role, min_post_role, is_pinned)
      VALUES
        ('ch_general', 'general', 'Main team chat (open to Recruits)', 'recruit', 'recruit', FALSE),
        ('ch_announcements', 'announcements', 'Official team announcements (Officer+ post, permanent)', 'member', 'officer', TRUE),
        ('ch_lfg', 'lfg-gaming', 'Party up & custom lobbies', 'member', 'member', FALSE),
        ('ch_council', 'leadership', 'Founder, Officers & Veterans', 'veteran', 'veteran', FALSE)
      ON CONFLICT DO NOTHING
    `;
  }

  const grpCount = await sql`SELECT COUNT(*)::int AS c FROM twist_game_groups`;
  if ((grpCount[0]?.c || 0) === 0) {
    const defaults = [
      ['grp_lol', 'League of Legends', 'ch_lol', 'league-of-legends'],
      ['grp_val', 'Valorant', 'ch_val', 'valorant'],
      ['grp_mlbb', 'Mobile Legends', 'ch_mlbb', 'mobile-legends'],
    ];
    for (const [gid, gname, cid, cname] of defaults) {
      await sql`INSERT INTO twist_game_groups (id, name) VALUES (${gid}, ${gname}) ON CONFLICT DO NOTHING`;
      await sql`
        INSERT INTO twist_channels (id, name, description, min_view_role, min_post_role, game_group_id)
        VALUES (${cid}, ${cname}, ${gname + ' team channel'}, 'member', 'member', ${gid})
        ON CONFLICT DO NOTHING
      `;
    }
  }

  schemaReady = true;
}

export async function enforceAutoRules(sql) {
  // 1. Auto-promote Members who have been official Members for >= 365 days to Veteran
  await sql`
    UPDATE twist_users
    SET role = 'veteran'
    WHERE role = 'member'
      AND member_since IS NOT NULL
      AND member_since <= NOW() - INTERVAL '365 days'
  `;
  // 2. Auto-lock Recruits whose 30-day trial has ended
  await sql`
    UPDATE twist_users
    SET is_locked = TRUE
    WHERE role = 'recruit'
      AND trial_ends_at IS NOT NULL
      AND trial_ends_at <= NOW()
  `;
}

export function generateId(prefix = '') {
  const rand = crypto.randomBytes(8).toString('base64url');
  return prefix ? `${prefix}_${rand}` : rand;
}

export function generateInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[bytes[i] % chars.length];
  return out;
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, stored) {
  const [salt, key] = (stored || '').split(':');
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function getSecret() {
  return process.env.AUTH_SECRET || process.env.DATABASE_URL || 'twist-dev-secret';
}

export function signToken(user) {
  const payload = Buffer.from(JSON.stringify({ uid: user.id, username: user.username })).toString('base64url');
  const sig = crypto.createHmac('sha256', getSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyToken(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const raw = authHeader.slice(7).trim();
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', getSecret()).update(payload).digest('base64url');
  if (sig !== expected) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export async function getAuthedUser(sql, req) {
  const session = verifyToken(req.headers.authorization);
  if (!session?.uid) return null;
  await enforceAutoRules(sql);
  const rows = await sql`
    SELECT id, username, nickname, role, presence, bio, game_ids,
           trial_ends_at, member_since, is_locked, created_at
    FROM twist_users
    WHERE id = ${session.uid}
  `;
  return rows[0] || null;
}

export function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-key, x-admin-user');
}
