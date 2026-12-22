import { getDb, ensureSchema, generateId, setCors } from './_db.js';

function formatAnswerValue(val) {
  if (Array.isArray(val)) return val.map((v) => String(v || '').trim()).filter(Boolean).join(', ');
  return String(val ?? '').trim();
}

function pickSummaryField(questions, answers, idHints, labelHints) {
  for (const q of questions) {
    if (idHints.includes(q.id)) {
      const v = formatAnswerValue(answers[q.id]);
      if (v) return v;
    }
  }
  for (const q of questions) {
    const lbl = (q.label || '').toLowerCase();
    if (labelHints.some((h) => lbl.includes(h))) {
      const v = formatAnswerValue(answers[q.id]);
      if (v) return v;
    }
  }
  return '';
}

export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const sql = getDb();
    await ensureSchema(sql);

    if (req.method === 'GET') {
      const rows = await sql`SELECT title, description, questions, updated_at FROM twist_form_config WHERE id = 'default'`;
      const form = rows[0] || { title: 'Tw1sT Membership Application', description: '', questions: [] };
      return res.status(200).json({ form });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const formRows = await sql`SELECT questions FROM twist_form_config WHERE id = 'default'`;
    const questions = Array.isArray(formRows[0]?.questions) ? formRows[0].questions : [];

    const rawAnswers = req.body?.answers && typeof req.body.answers === 'object' ? req.body.answers : null;
    const cleanAnswers = {};
    const snapshot = [];

    if (rawAnswers && questions.length > 0) {
      for (const q of questions) {
        const raw = rawAnswers[q.id];
        let val;
        if (q.type === 'checkboxes') {
          val = Array.isArray(raw) ? raw.map((x) => String(x || '').trim()).filter(Boolean) : [];
          if (q.required && val.length === 0) {
            return res.status(400).json({ error: `Please select at least one option for "${q.label}".` });
          }
        } else {
          val = String(raw ?? '').trim();
          if (q.required && !val) {
            return res.status(400).json({ error: `"${q.label}" is required.` });
          }
        }
        cleanAnswers[q.id] = val;
        snapshot.push({ id: q.id, label: q.label, type: q.type });
      }
    } else {
      // Backwards-compatible fallback
      const ign = (req.body?.ign || '').toString().trim();
      const games = (req.body?.games || '').toString().trim();
      const contact = (req.body?.contact || '').toString().trim();
      const message = (req.body?.message || '').toString().trim();
      if (ign.length < 2) return res.status(400).json({ error: 'IGN / Nickname is required.' });
      cleanAnswers.q_ign = ign;
      cleanAnswers.q_games = games;
      cleanAnswers.q_contact = contact;
      cleanAnswers.q_purpose = message;
      snapshot.push(
        { id: 'q_ign', label: 'IGN / Nickname', type: 'short_text' },
        { id: 'q_games', label: 'Games Played', type: 'short_text' },
        { id: 'q_contact', label: 'Contact', type: 'short_text' },
        { id: 'q_purpose', label: 'Purpose / About', type: 'paragraph' }
      );
    }

    const ign =
      pickSummaryField(questions, cleanAnswers, ['q_ign'], ['ign', 'nickname', 'name', 'alias']) ||
      formatAnswerValue(Object.values(cleanAnswers)[0]) ||
      'Applicant';
    const games = pickSummaryField(questions, cleanAnswers, ['q_games'], ['game']);
    const contact = pickSummaryField(questions, cleanAnswers, ['q_contact'], ['contact', 'discord', 'messenger', 'email']);
    const message = pickSummaryField(questions, cleanAnswers, ['q_purpose', 'q_notes'], ['purpose', 'why', 'about', 'note']);

    const id = generateId('app');
    await sql`
      INSERT INTO twist_applications (id, ign, games, contact, message, answers, form_snapshot)
      VALUES (
        ${id}, ${ign.slice(0, 80)}, ${games.slice(0, 300)}, ${contact.slice(0, 200)}, ${message.slice(0, 1000)},
        ${JSON.stringify(cleanAnswers)}::jsonb,
        ${JSON.stringify(snapshot)}::jsonb
      )
    `;

    return res.status(201).json({ ok: true, id });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
