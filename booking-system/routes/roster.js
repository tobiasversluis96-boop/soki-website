/**
 * routes/roster.js - personeelsrooster (alleen beheerder)
 *
 * - roster_people: wie er in het rooster staat (eigenaar, werknemer, vrijwilliger)
 * - roster_template: het vaste weekpatroon per persoon
 * - roster_weeks/roster_shifts: per week vastgelegde diensten. Een week wordt
 *   bij het eerste bekijken uit het standaardrooster opgebouwd en staat daarna
 *   vast, zodat het archief en de urentelling niet achteraf veranderen.
 * - Afwezigheid (roster_absences): iemand is van datum tot datum weg; diens
 *   standaarddiensten op die dagen gaan naar wie overneemt, en terug als de
 *   afwezigheid wordt aangepast of verwijderd. Handmatig aangepaste diensten
 *   (original_person_id leeg) blijven altijd zoals ze zijn.
 */
const express = require('express');
const { getPool, queries } = require('../db/database');
const { requireAdmin } = require('./admin');

const router = express.Router();
router.use(requireAdmin);

const ROLES = ['eigenaar', 'werknemer', 'vrijwilliger'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// ── Datumhulpjes (strings 'YYYY-MM-DD', rekenen in UTC zodat DST niet meetelt) ──
const toUTC = d => new Date(d + 'T00:00:00Z');
const fmt = dt => dt.toISOString().slice(0, 10);
const addDays = (d, n) => { const x = toUTC(d); x.setUTCDate(x.getUTCDate() + n); return fmt(x); };
const mondayOf = d => { const x = toUTC(d); const dow = (x.getUTCDay() + 6) % 7; x.setUTCDate(x.getUTCDate() - dow); return fmt(x); };
const nlToday = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam' }).format(new Date());
const validDate = d => DATE.test(String(d || '')) && !Number.isNaN(toUTC(d).getTime());

function minutes(start, end) {
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  let m = (eh * 60 + em) - (sh * 60 + sm);
  if (m <= 0) m += 24 * 60; // dienst over middernacht
  return m;
}

// Andere eigenaar: standaard wie overneemt bij afwezigheid
async function otherOwner(db, personId) {
  const { rows } = await db.query(
    `SELECT id FROM roster_people WHERE role = 'eigenaar' AND is_active AND id <> $1 ORDER BY sort_order, id LIMIT 1`, [personId]);
  return rows[0] ? rows[0].id : null;
}

// Afwezigheid toepassen op de diensten tussen twee data: wie afwezig is krijgt
// zijn standaarddiensten niet, wie overneemt wel. Zonder afwezigheid terug
// naar de oorspronkelijke persoon.
async function applyAbsences(db, from, to) {
  await db.query(`
    UPDATE roster_shifts s SET person_id = COALESCE((
        SELECT a.cover_person_id FROM roster_absences a
        WHERE a.person_id = s.original_person_id AND s.date BETWEEN a.start_date AND a.end_date
          AND a.cover_person_id IS NOT NULL
        ORDER BY a.id DESC LIMIT 1), s.original_person_id)
    WHERE s.original_person_id IS NOT NULL AND s.date BETWEEN $1 AND $2`, [from, to]);
}

// Standaarddiensten van een week (opnieuw) aanmaken. Losse, handmatig
// toegevoegde diensten blijven staan.
async function fillFromTemplate(db, weekStart) {
  await db.query(`
    INSERT INTO roster_shifts (date, person_id, original_person_id, start_time, end_time, note, from_template)
    SELECT TO_CHAR($1::date + (t.weekday - 1), 'YYYY-MM-DD'), t.person_id, t.person_id, t.start_time, t.end_time, t.note, TRUE
    FROM roster_template t JOIN roster_people p ON p.id = t.person_id AND p.is_active`, [weekStart]);
  await applyAbsences(db, weekStart, addDays(weekStart, 6));
}

// Week aanmaken als hij nog niet bestaat (alleen huidige en toekomstige weken)
async function ensureWeek(weekStart) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'INSERT INTO roster_weeks (week_start) VALUES ($1) ON CONFLICT (week_start) DO NOTHING RETURNING week_start', [weekStart]);
    if (rows.length) await fillFromTemplate(client, weekStart);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ── Overzicht: mensen, standaardrooster en een reeks weken ──
// GET /overview?from=YYYY-MM-DD&weeks=13
router.get('/overview', async (req, res) => {
  const today = nlToday();
  const thisWeek = mondayOf(today);
  const from = validDate(req.query.from) ? mondayOf(req.query.from) : thisWeek;
  const count = Math.min(26, Math.max(1, parseInt(req.query.weeks, 10) || 13));
  const weekStarts = Array.from({ length: count }, (_, i) => addDays(from, i * 7));
  for (const w of weekStarts) if (w >= thisWeek) await ensureWeek(w);

  const pool = getPool();
  const last = addDays(weekStarts[weekStarts.length - 1], 6);
  const [people, template, weeks, shifts, extra, absences] = await Promise.all([
    pool.query('SELECT * FROM roster_people ORDER BY is_active DESC, sort_order, id'),
    pool.query('SELECT * FROM roster_template ORDER BY weekday, start_time, id'),
    pool.query('SELECT week_start, away_person_id FROM roster_weeks WHERE week_start = ANY($1)', [weekStarts]),
    pool.query('SELECT * FROM roster_shifts WHERE date BETWEEN $1 AND $2 ORDER BY date, start_time, id', [from, last]),
    pool.query('SELECT id, person_id, label, hours_per_week::float AS hours_per_week, hours_when_absent::float AS hours_when_absent FROM roster_extra ORDER BY person_id, id'),
    pool.query('SELECT * FROM roster_absences ORDER BY start_date DESC, id DESC'),
  ]);
  const awayByWeek = Object.fromEntries(weeks.rows.map(w => [w.week_start, w.away_person_id]));
  res.json({
    today, this_week: thisWeek,
    people: people.rows,
    template: template.rows,
    extra: extra.rows,
    absences: absences.rows,
    weeks: weekStarts.map(w => ({
      week_start: w,
      exists: w in awayByWeek,
      away_person_id: awayByWeek[w] || null,
      shifts: shifts.rows.filter(s => s.date >= w && s.date <= addDays(w, 6)),
    })),
  });
});

// Weken in het archief (verleden) die diensten hebben, nieuwste eerst
router.get('/archive', async (_req, res) => {
  const thisWeek = mondayOf(nlToday());
  const { rows } = await getPool().query(`
    SELECT w.week_start, w.away_person_id, COUNT(s.id)::int AS shifts
    FROM roster_weeks w LEFT JOIN roster_shifts s ON s.date BETWEEN w.week_start AND TO_CHAR(w.week_start::date + 6, 'YYYY-MM-DD')
    WHERE w.week_start < $1
    GROUP BY w.week_start, w.away_person_id
    ORDER BY w.week_start DESC`, [thisWeek]);
  res.json(rows);
});

// ── Mensen ──
function parsePerson(b) {
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) return { error: 'Vul een naam in.' };
  const role = ROLES.includes(b.role) ? b.role : 'werknemer';
  const color = /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#C4704A';
  return { p: { name, role, color, is_active: b.is_active !== false, sort_order: parseInt(b.sort_order, 10) || 0 } };
}

router.post('/people', async (req, res) => {
  const { p, error } = parsePerson(req.body || {});
  if (error) return res.status(400).json({ error });
  const { rows } = await getPool().query(
    'INSERT INTO roster_people (name, role, color, is_active, sort_order) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [p.name, p.role, p.color, p.is_active, p.sort_order]);
  res.status(201).json({ ok: true, id: rows[0].id });
});

router.put('/people/:id', async (req, res) => {
  const { p, error } = parsePerson(req.body || {});
  if (error) return res.status(400).json({ error });
  const { rowCount } = await getPool().query(
    'UPDATE roster_people SET name=$2, role=$3, color=$4, is_active=$5, sort_order=$6 WHERE id=$1',
    [parseInt(req.params.id, 10), p.name, p.role, p.color, p.is_active, p.sort_order]);
  if (!rowCount) return res.status(404).json({ error: 'Niet gevonden.' });
  res.json({ ok: true });
});

// ── Standaardrooster ──
// PUT /template { entries: [{person_id, weekday, start_time, end_time, note}], apply_from?: 'YYYY-MM-DD' }
// Vervangt het hele standaardrooster. Met apply_from worden de standaard-
// diensten in die en latere (al aangemaakte) weken opnieuw opgebouwd;
// handmatig toegevoegde diensten blijven staan.
router.put('/template', async (req, res) => {
  const entries = Array.isArray(req.body && req.body.entries) ? req.body.entries : null;
  if (!entries) return res.status(400).json({ error: 'Geen rooster ontvangen.' });
  for (const e of entries) {
    if (!(parseInt(e.person_id, 10) > 0) || !(e.weekday >= 1 && e.weekday <= 7) || !TIME.test(e.start_time) || !TIME.test(e.end_time))
      return res.status(400).json({ error: 'Controleer de diensten: elke dienst heeft een persoon, dag en begin- en eindtijd (UU:MM).' });
  }
  const applyFrom = req.body.apply_from && validDate(req.body.apply_from) ? mondayOf(req.body.apply_from) : null;
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM roster_template');
    for (const e of entries) {
      await client.query('INSERT INTO roster_template (person_id, weekday, start_time, end_time, note) VALUES ($1,$2,$3,$4,$5)',
        [parseInt(e.person_id, 10), e.weekday, e.start_time, e.end_time, e.note ? String(e.note).slice(0, 200) : null]);
    }
    let weeks = 0;
    if (applyFrom) {
      const { rows } = await client.query('SELECT week_start FROM roster_weeks WHERE week_start >= $1', [applyFrom]);
      for (const w of rows) {
        await client.query(`DELETE FROM roster_shifts WHERE from_template AND date BETWEEN $1 AND $2`, [w.week_start, addDays(w.week_start, 6)]);
        await fillFromTemplate(client, w.week_start);
        weeks++;
      }
    }
    await client.query('COMMIT');
    queries.auditLog({ actor_type: 'admin', actor_id: req.admin.adminId, action: 'roster_template_saved', detail: `${entries.length} diensten${applyFrom ? `, toegepast vanaf ${applyFrom} (${weeks} weken)` : ''}`, ip: req.ip });
    res.json({ ok: true, weeks_updated: weeks });
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
});

// ── Vaste uren naast de vloer ──
// PUT /extra { entries: [{person_id, label, hours_per_week}] } - vervangt de lijst
router.put('/extra', async (req, res) => {
  const entries = Array.isArray(req.body && req.body.entries) ? req.body.entries : null;
  if (!entries) return res.status(400).json({ error: 'Geen lijst ontvangen.' });
  const clean = [];
  for (const e of entries) {
    const label = String(e.label || '').trim().slice(0, 60);
    const hours = Number(String(e.hours_per_week).replace(',', '.'));
    const absentRaw = String(e.hours_when_absent ?? '').trim();
    const absent = absentRaw === '' ? 0 : Number(absentRaw.replace(',', '.'));
    if (!(parseInt(e.person_id, 10) > 0) || !label || !(hours >= 0 && hours <= 80) || !(absent >= 0 && absent <= 80))
      return res.status(400).json({ error: 'Elke regel heeft een persoon, een omschrijving en 0 tot 80 uur per week.' });
    clean.push([parseInt(e.person_id, 10), label, hours, absent]);
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM roster_extra');
    for (const c of clean) await client.query('INSERT INTO roster_extra (person_id, label, hours_per_week, hours_when_absent) VALUES ($1,$2,$3,$4)', c);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  res.json({ ok: true });
});

// ── Afwezigheid (vakantie) op specifieke data ──
async function parseAbsence(b) {
  const person = parseInt(b.person_id, 10);
  if (!(person > 0)) return { error: 'Kies wie er afwezig is.' };
  if (!validDate(b.start_date) || !validDate(b.end_date)) return { error: 'Vul een begin- en einddatum in.' };
  if (b.end_date < b.start_date) return { error: 'De einddatum ligt voor de begindatum.' };
  let cover = b.cover_person_id === '' || b.cover_person_id === null || b.cover_person_id === undefined
    ? await otherOwner(getPool(), person) : parseInt(b.cover_person_id, 10);
  if (cover === person) return { error: 'Iemand kan niet zijn eigen diensten overnemen.' };
  return { a: { person_id: person, start_date: b.start_date, end_date: b.end_date, cover_person_id: cover || null,
    note: b.note ? String(b.note).slice(0, 200) : null } };
}

// Weken in een periode aanmaken (huidige en toekomstige) en de afwezigheid toepassen
async function refreshRange(from, to) {
  const thisWeek = mondayOf(nlToday());
  for (let w = mondayOf(from); w <= to; w = addDays(w, 7)) if (w >= thisWeek) await ensureWeek(w);
  await applyAbsences(getPool(), from, to);
}

router.post('/absences', async (req, res) => {
  const { a, error } = await parseAbsence(req.body || {});
  if (error) return res.status(400).json({ error });
  const { rows } = await getPool().query(
    'INSERT INTO roster_absences (person_id, start_date, end_date, cover_person_id, note) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [a.person_id, a.start_date, a.end_date, a.cover_person_id, a.note]);
  await refreshRange(a.start_date, a.end_date);
  res.status(201).json({ ok: true, id: rows[0].id });
});

router.put('/absences/:id', async (req, res) => {
  const { a, error } = await parseAbsence(req.body || {});
  if (error) return res.status(400).json({ error });
  const pool = getPool();
  const { rows: old } = await pool.query('SELECT start_date, end_date FROM roster_absences WHERE id = $1', [parseInt(req.params.id, 10)]);
  if (!old.length) return res.status(404).json({ error: 'Niet gevonden.' });
  await pool.query('UPDATE roster_absences SET person_id=$2, start_date=$3, end_date=$4, cover_person_id=$5, note=$6 WHERE id=$1',
    [parseInt(req.params.id, 10), a.person_id, a.start_date, a.end_date, a.cover_person_id, a.note]);
  // Oude en nieuwe periode allebei bijwerken
  await refreshRange(old[0].start_date < a.start_date ? old[0].start_date : a.start_date, old[0].end_date > a.end_date ? old[0].end_date : a.end_date);
  res.json({ ok: true });
});

router.delete('/absences/:id', async (req, res) => {
  const pool = getPool();
  const { rows } = await pool.query('DELETE FROM roster_absences WHERE id = $1 RETURNING start_date, end_date', [parseInt(req.params.id, 10)]);
  if (!rows.length) return res.status(404).json({ error: 'Niet gevonden.' });
  await applyAbsences(pool, rows[0].start_date, rows[0].end_date);
  res.json({ ok: true });
});

// Week opnieuw opbouwen vanuit het standaardrooster (handmatige diensten blijven)
router.post('/weeks/:week/reset', async (req, res) => {
  if (!validDate(req.params.week)) return res.status(400).json({ error: 'Ongeldige week.' });
  const week = mondayOf(req.params.week);
  await ensureWeek(week);
  const pool = getPool();
  await pool.query('DELETE FROM roster_shifts WHERE from_template AND date BETWEEN $1 AND $2', [week, addDays(week, 6)]);
  await fillFromTemplate(pool, week);
  res.json({ ok: true });
});

// ── Losse diensten ──
function parseShift(b) {
  if (!validDate(b.date)) return { error: 'Ongeldige datum.' };
  if (!TIME.test(b.start_time || '') || !TIME.test(b.end_time || '')) return { error: 'Vul begin- en eindtijd in (UU:MM).' };
  const person = parseInt(b.person_id, 10);
  if (!(person > 0)) return { error: 'Kies een persoon.' };
  return { s: { date: b.date, person_id: person, start_time: b.start_time, end_time: b.end_time, note: b.note ? String(b.note).slice(0, 200) : null } };
}

router.post('/shifts', async (req, res) => {
  const { s, error } = parseShift(req.body || {});
  if (error) return res.status(400).json({ error });
  const { rows } = await getPool().query(
    `INSERT INTO roster_shifts (date, person_id, original_person_id, start_time, end_time, note, from_template)
     VALUES ($1,$2,NULL,$3,$4,$5,FALSE) RETURNING id`, [s.date, s.person_id, s.start_time, s.end_time, s.note]);
  res.status(201).json({ ok: true, id: rows[0].id });
});

// Aanpassen: de dienst hoort daarna bij wie er nu staat (een vakantieknop
// verschuift hem niet meer)
router.put('/shifts/:id', async (req, res) => {
  const { s, error } = parseShift(req.body || {});
  if (error) return res.status(400).json({ error });
  const { rowCount } = await getPool().query(`
    UPDATE roster_shifts SET date=$2, person_id=$3, start_time=$4, end_time=$5, note=$6,
      original_person_id = CASE WHEN person_id = $3 THEN original_person_id ELSE NULL END
    WHERE id = $1`, [parseInt(req.params.id, 10), s.date, s.person_id, s.start_time, s.end_time, s.note]);
  if (!rowCount) return res.status(404).json({ error: 'Dienst niet gevonden.' });
  res.json({ ok: true });
});

router.delete('/shifts/:id', async (req, res) => {
  const { rowCount } = await getPool().query('DELETE FROM roster_shifts WHERE id = $1', [parseInt(req.params.id, 10)]);
  if (!rowCount) return res.status(404).json({ error: 'Dienst niet gevonden.' });
  res.json({ ok: true });
});

// ── Urenteller ──
// Per persoon de geroosterde uren: deze week, deze maand, vorige maand, dit
// jaar en (optioneel) een eigen periode ?from=&to=
router.get('/hours', async (req, res) => {
  const today = nlToday();
  const week = mondayOf(today);
  const month = today.slice(0, 8) + '01';
  const prevMonth = fmt(new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 2, 1)));
  const year = today.slice(0, 4) + '-01-01';
  const ranges = {
    week:       [week, addDays(week, 6)],
    month:      [month, addDays(fmt(new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7), 1))), -1)],
    prev_month: [prevMonth, addDays(month, -1)],
    year:       [year, today.slice(0, 4) + '-12-31'],
  };
  if (validDate(req.query.from) && validDate(req.query.to)) ranges.custom = [req.query.from, req.query.to];
  const pool = getPool();
  const lo = Object.values(ranges).map(r => r[0]).sort()[0];
  const hi = Object.values(ranges).map(r => r[1]).sort().slice(-1)[0];
  const [people, shifts, extra, weeks, start] = await Promise.all([
    pool.query('SELECT id, name, role, color, is_active FROM roster_people ORDER BY is_active DESC, sort_order, id'),
    pool.query('SELECT person_id, date, start_time, end_time FROM roster_shifts WHERE date BETWEEN $1 AND $2', [lo, hi]),
    pool.query(`SELECT person_id, SUM(hours_per_week)::float AS h, SUM(hours_when_absent)::float AS h_absent,
                       STRING_AGG(label, ', ' ORDER BY id) AS labels FROM roster_extra GROUP BY person_id`),
    pool.query('SELECT person_id, start_date, end_date FROM roster_absences WHERE end_date >= $1 AND start_date <= $2', [lo, hi]),
    pool.query('SELECT MIN(week_start) AS d FROM roster_weeks'),
  ]);
  // Vaste uren tellen pas vanaf de eerste roosterweek (niet met terugwerkende kracht)
  const rosterStart = start.rows[0].d || '9999-12-31';
  const absent = (personId, d) => weeks.rows.some(a => a.person_id === personId && d >= a.start_date && d <= a.end_date);
  const round1 = x => Math.round(x * 10) / 10;
  // Vaste uren naast de vloer: per dag 1/7 van het weektotaal; op dagen dat
  // iemand afwezig is 1/7 van het aantal "tijdens afwezigheid" (standaard 0)
  const extraHours = (personId, perWeek, perWeekAbsent, a, b) => {
    if (!perWeek && !perWeekAbsent) return 0;
    let total = 0;
    for (let d = a < rosterStart ? rosterStart : a; d <= b; d = addDays(d, 1))
      total += (absent(personId, d) ? perWeekAbsent : perWeek) / 7;
    return total;
  };
  const out = people.rows.map(p => {
    const mine = shifts.rows.filter(s => s.person_id === p.id);
    const ex = extra.rows.find(e => e.person_id === p.id);
    const floor = {}, other = {}, total = {};
    for (const [k, [a, b]] of Object.entries(ranges)) {
      floor[k] = round1(mine.filter(s => s.date >= a && s.date <= b).reduce((m, s) => m + minutes(s.start_time, s.end_time), 0) / 60);
      other[k] = round1(extraHours(p.id, ex ? ex.h : 0, ex ? ex.h_absent : 0, a, b));
      total[k] = round1(floor[k] + other[k]);
    }
    return { ...p, hours: total, floor, other, extra_labels: ex ? ex.labels : null, extra_per_week: ex ? ex.h : 0 };
  });
  res.json({ ranges, people: out });
});

module.exports = router;
