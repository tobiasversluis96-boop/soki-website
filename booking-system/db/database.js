/**
 * db/database.js
 * PostgreSQL database using node-postgres (pg).
 * Railway injects DATABASE_URL automatically when you add a Postgres plugin.
 */

const { Pool } = require('pg');

// Toegangsrechten van medewerkers (staff_users.perm_*), zie routes/admin.js
const STAFF_PERM_COLUMNS = ['perm_revenue', 'perm_bookings', 'perm_slots', 'perm_generate', 'perm_schedule', 'perm_scan',
  'perm_customers', 'perm_messages', 'perm_walkin', 'perm_subscriptions', 'perm_giftcards', 'perm_discounts'];
const bcrypt   = require('bcryptjs');
const stripe   = require('stripe')(process.env.STRIPE_SECRET_KEY);

// TLS: with DATABASE_CA_CERT set (PEM contents) the server certificate is fully
// verified; without it we still encrypt but can't verify the cert (Railway's
// internal proxy doesn't present a publicly-trusted certificate).
const sslConfig = process.env.DATABASE_CA_CERT
  ? { ca: process.env.DATABASE_CA_CERT, rejectUnauthorized: true }
  : process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslConfig,
});

function getPool() { return pool; }

// Ongeldige datums (bijv. new Date(NaN) uit een Stripe-veld dat ontbreekt)
// nooit naar Postgres sturen: dat geeft "0NaN-NaN-NaN" en laat de query falen
function validDateOrNull(d) {
  if (d === null || d === undefined) return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date;
}

// ─── Schema ───────────────────────────────────────────────────────────────────

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id            SERIAL      PRIMARY KEY,
    name          TEXT        NOT NULL,
    email         TEXT        UNIQUE NOT NULL,
    password_hash TEXT        NOT NULL,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS admin_users (
    id            SERIAL      PRIMARY KEY,
    email         TEXT        UNIQUE NOT NULL,
    password_hash TEXT        NOT NULL,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS session_types (
    id           SERIAL  PRIMARY KEY,
    name         TEXT    NOT NULL,
    description  TEXT,
    duration_min INTEGER NOT NULL,
    price_cents  INTEGER NOT NULL,
    max_capacity INTEGER NOT NULL DEFAULT 15,
    color        TEXT    DEFAULT '#D94D1A',
    is_active    BOOLEAN DEFAULT TRUE
  );

  CREATE TABLE IF NOT EXISTS time_slots (
    id              SERIAL      PRIMARY KEY,
    session_type_id INTEGER     NOT NULL REFERENCES session_types(id),
    date            VARCHAR(10) NOT NULL,
    start_time      VARCHAR(5)  NOT NULL,
    end_time        VARCHAR(5)  NOT NULL,
    max_capacity    INTEGER,
    is_cancelled    BOOLEAN     DEFAULT FALSE,
    notes           TEXT,
    created_at      TIMESTAMPTZ DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS bookings (
    id                       SERIAL      PRIMARY KEY,
    user_id                  INTEGER     NOT NULL REFERENCES users(id),
    time_slot_id             INTEGER     NOT NULL REFERENCES time_slots(id),
    group_size               INTEGER     NOT NULL DEFAULT 1,
    status                   TEXT        DEFAULT 'pending',
    stripe_payment_intent_id TEXT,
    stripe_payment_status    TEXT,
    total_cents              INTEGER     NOT NULL,
    notes                    TEXT,
    confirmation_sent        BOOLEAN     DEFAULT FALSE,
    created_at               TIMESTAMPTZ DEFAULT NOW()
  );
`;

// ─── Seed data ────────────────────────────────────────────────────────────────

async function seedSessionTypes() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM session_types');
  if (rows[0].n > 0) return;

  const sql = `
    INSERT INTO session_types (name, description, duration_min, price_cents, max_capacity, color)
    VALUES ($1, $2, $3, $4, $5, $6)
  `;
  await pool.query(sql, ['Everyday Sauna',      'Free-flow access to our sauna and ice baths. Move at your own pace.',                        50,  1500,  15, '#C4704A']);
  await pool.query(sql, ['Extended Sauna',       'Extended session with sauna, ice baths and unlimited lounge time.',                          80,  2000,  15, '#3F6B4A']);
  await pool.query(sql, ['Ambient Sauna',        'Sauna meets immersive DJ set. Cushions, low lighting, deep rest.',                           80,  2500,  14, '#D94D1A']);
  await pool.query(sql, ['Aufguss / Opgieting',  'Traditional ritual with essential oils and a visualisation or meditation.',                                  90,  2500,  15, '#7A4069']);
}

async function seedTimeSlots() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM time_slots');
  if (rows[0].n > 0) return;

  const sql = `INSERT INTO time_slots (session_type_id, date, start_time, end_time) VALUES ($1, $2, $3, $4)`;
  const today = new Date();

  function addDays(d, n) { const r = new Date(d); r.setDate(r.getDate() + n); return r; }
  function fmt(d)         { return d.toISOString().split('T')[0]; }

  for (let week = 0; week < 4; week++) {
    for (let wd = 3; wd <= 4; wd++) {
      const day = addDays(today, week * 7 + ((wd - today.getDay() + 7) % 7));
      if (day > today) {
        await pool.query(sql, [1, fmt(day), '16:00', '21:00']);
        await pool.query(sql, [1, fmt(day), '18:00', '21:00']);
        await pool.query(sql, [2, fmt(day), '16:00', '22:00']);
      }
    }
    for (let wd = 5; wd <= 6; wd++) {
      const day = addDays(today, week * 7 + ((wd - today.getDay() + 7) % 7));
      if (day > today) {
        await pool.query(sql, [2, fmt(day), '12:00', '14:30']);
        await pool.query(sql, [2, fmt(day), '15:00', '17:30']);
        await pool.query(sql, [3, fmt(day), '19:30', '22:00']);
        await pool.query(sql, [1, fmt(day), '12:00', '13:30']);
      }
    }
    const sun = addDays(today, week * 7 + ((0 - today.getDay() + 7) % 7) || 7);
    if (sun > today) {
      await pool.query(sql, [2, fmt(sun), '12:00', '14:30']);
      await pool.query(sql, [4, fmt(sun), '15:00', '17:00']);
      if (week % 2 === 0) await pool.query(sql, [3, fmt(sun), '15:00', '17:00']);
    }
  }
}

async function seedAdmin() {
  const email = process.env.ADMIN_EMAIL || 'admin@sokisocialsauna.nl';

  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM admin_users');
  if (rows[0].n > 0) {
    // Keep the admin password in sync with ADMIN_PASSWORD so it can be
    // changed from Railway without direct database access
    if (process.env.ADMIN_PASSWORD) {
      const { rows: admins } = await pool.query('SELECT id, password_hash FROM admin_users WHERE email = $1', [email]);
      const admin = admins[0];
      if (admin && !(await bcrypt.compare(process.env.ADMIN_PASSWORD, admin.password_hash))) {
        const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
        await pool.query('UPDATE admin_users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2', [hash, admin.id]);
        console.log('✓ Admin password updated from ADMIN_PASSWORD env var');
      }
    }
    return;
  }

  // Never seed a guessable default password in production
  if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_PASSWORD) {
    console.error('✗ Admin NOT seeded: set ADMIN_PASSWORD env var (no default allowed in production)');
    return;
  }

  const password = process.env.ADMIN_PASSWORD || 'soki_admin_2024';
  const hash     = await bcrypt.hash(password, 12);
  await pool.query('INSERT INTO admin_users (email, password_hash) VALUES ($1, $2)', [email, hash]);
  console.log(`✓ Admin seeded: ${email}`);
}

async function seedSubscriptionPlans() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM subscription_plans');
  if (rows[0].n > 0) return;

  // Create SOKI Weekly plan
  const prod1 = await stripe.products.create({ name: 'SOKI Weekly' });
  const price1 = await stripe.prices.create({
    product: prod1.id,
    unit_amount: 4900,
    currency: 'eur',
    recurring: { interval: 'month' },
  });
  await pool.query(
    'INSERT INTO subscription_plans (name, credits_per_month, price_cents, stripe_price_id) VALUES ($1, $2, $3, $4)',
    ['SOKI Weekly', 4, 4900, price1.id]
  );

  // Create SOKI Unlimited plan
  const prod2 = await stripe.products.create({ name: 'SOKI Unlimited' });
  const price2 = await stripe.prices.create({
    product: prod2.id,
    unit_amount: 9900,
    currency: 'eur',
    recurring: { interval: 'month' },
  });
  await pool.query(
    'INSERT INTO subscription_plans (name, credits_per_month, price_cents, stripe_price_id) VALUES ($1, $2, $3, $4)',
    ['SOKI Unlimited', null, 9900, price2.id]
  );

  console.log('✓ Subscription plans seeded');
}

async function seedPunchPassBundles() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM punch_pass_bundles');
  if (rows[0].n > 0) return;
  await pool.query(
    'INSERT INTO punch_pass_bundles (name, credits, price_cents) VALUES ($1, $2, $3)',
    ['Punch Pass', 10, 15000]
  );
  console.log('✓ Punch pass bundle seeded');
}

// Eenmalige migratie: Unlimited ging van €89 naar €99. Stripe-prijzen zijn
// onveranderlijk, dus we maken een nieuwe prijs aan op hetzelfde product en
// koppelen die aan het plan. Draait alleen zolang de oude prijs nog actief is.
async function migrateUnlimitedPrice() {
  const { rows } = await pool.query(
    "SELECT id, stripe_price_id FROM subscription_plans WHERE name = 'Unlimited' AND price_cents = 8900"
  );
  for (const plan of rows) {
    try {
      const oldPrice = await stripe.prices.retrieve(plan.stripe_price_id);
      const newPrice = await stripe.prices.create({
        product: typeof oldPrice.product === 'string' ? oldPrice.product : oldPrice.product.id,
        unit_amount: 9900,
        currency: 'eur',
        recurring: { interval: 'month' },
      });
      await pool.query(
        'UPDATE subscription_plans SET price_cents = 9900, stripe_price_id = $2 WHERE id = $1',
        [plan.id, newPrice.id]
      );
      console.log('✓ Unlimited plan price migrated to €99');
    } catch (e) {
      console.error('Unlimited price migration failed (non-fatal):', e.message);
    }
  }
}

// Eenmalige migratie: plannen hernoemd naar SOKI Weekly / SOKI Unlimited.
// Hernoemt ook het bijbehorende Stripe-product zodat facturen kloppen.
async function migratePlanNames() {
  const renames = [
    { from: 'Everyday Member', to: 'SOKI Weekly' },
    { from: 'Unlimited', to: 'SOKI Unlimited' },
  ];
  for (const { from, to } of renames) {
    try {
      const { rows } = await pool.query(
        'UPDATE subscription_plans SET name = $1 WHERE name = $2 RETURNING stripe_price_id',
        [to, from]
      );
      for (const row of rows) {
        const price = await stripe.prices.retrieve(row.stripe_price_id);
        const productId = typeof price.product === 'string' ? price.product : price.product.id;
        await stripe.products.update(productId, { name: to });
        console.log(`✓ Plan renamed: ${from} → ${to}`);
      }
    } catch (e) {
      console.error(`Plan rename ${from} → ${to} failed (non-fatal):`, e.message);
    }
  }
}

// Eenmalige migratie: Weekly stond op €39 maar hoort €49 te zijn. Nieuwe
// Stripe-prijs op hetzelfde product, oude prijs archiveren zodat niemand
// zich er nog op kan abonneren. Bestaande abonnees houden hun oude prijs.
async function migrateWeeklyPrice() {
  const { rows } = await pool.query(
    "SELECT id, stripe_price_id FROM subscription_plans WHERE name = 'SOKI Weekly' AND price_cents = 3900"
  );
  for (const plan of rows) {
    try {
      const oldPrice = await stripe.prices.retrieve(plan.stripe_price_id);
      const newPrice = await stripe.prices.create({
        product: typeof oldPrice.product === 'string' ? oldPrice.product : oldPrice.product.id,
        unit_amount: 4900,
        currency: 'eur',
        recurring: { interval: 'month' },
      });
      await pool.query(
        'UPDATE subscription_plans SET price_cents = 4900, stripe_price_id = $2 WHERE id = $1',
        [plan.id, newPrice.id]
      );
      await stripe.prices.update(plan.stripe_price_id, { active: false });
      console.log('✓ Weekly plan price migrated to €49');
    } catch (e) {
      console.error('Weekly price migration failed (non-fatal):', e.message);
    }
  }
}

// ─── Public init ──────────────────────────────────────────────────────────────

async function initializeDB() {
  await pool.query(SCHEMA);
  // Eenmalige datamigraties lopen via migration_flags: zonder vlag draaiden de
  // blokken hieronder bij élke herstart opnieuw en draaiden ze handmatige
  // prijs-/capaciteitsaanpassingen in het admin-paneel telkens terug.
  await pool.query(`CREATE TABLE IF NOT EXISTS migration_flags (name TEXT PRIMARY KEY, done_at TIMESTAMPTZ DEFAULT NOW())`);
  async function runOnce(flagName, fn) {
    const { rows } = await pool.query(
      `INSERT INTO migration_flags (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING name`, [flagName]);
    if (rows.length) await fn();
  }

  // NB: de runOnce-migratieblokken staan verderop, ná alle CREATE TABLE/ALTER
  // statements - ze verwijzen o.a. naar de waitlist-tabel die hier nog niet
  // bestaat op een verse database.
  async function runSept2026Migrations() {
  await runOnce('session_type_fixes_sept2026', async () => {
    // Sessietype hernoemd (sept 2026): Social Sauna heet voortaan Extended Sauna
    await pool.query(`UPDATE session_types SET name='Extended Sauna' WHERE name='Social Sauna'`);
    // Fix session type prices/durations if they were seeded with wrong values
    await pool.query(`UPDATE session_types SET duration_min=80, price_cents=2000 WHERE name='Extended Sauna'`);
    await pool.query(`UPDATE session_types SET duration_min=90, price_cents=2500 WHERE name='Aufguss / Opgieting'`);
    // Salt scrub is uit het Aufguss-programma; live DB had nog de oude omschrijving
    await pool.query(`UPDATE session_types SET description='Traditional ritual with essential oils and a visualisation or meditation.' WHERE name='Aufguss / Opgieting'`);
    // Ambient: 3-uursblok met 80 minuten saunatijd, twee groepen van 14 per avond (sinds sept 2026)
    await pool.query(`UPDATE session_types SET duration_min=80, max_capacity=14 WHERE name='Ambient Sauna'`);
    // Banken vergroot (sept 2026): standaard 15 plekken, behalve Ambient (blijft 14)
    await pool.query(`UPDATE session_types SET max_capacity = 15 WHERE name <> 'Ambient Sauna'`);
  });

  // Eenmalige herindeling van de al geplande Ambient-avonden (19 sep t/m 3 okt 2026):
  // 3 slots van 70 min (19:00/20:20/21:40) worden 2 groepen - 20:00-21:20 (sauna
  // eerst) en 21:30-23:00 (sauna als afsluiting). Bestaande boekingen en wachtlijst
  // gaan naar groep 1. Datumbereik is bewust begrensd zodat nieuw gegenereerde
  // slots nooit geraakt worden.
  // Ambient-prijsdifferentiatie (nov 2026): de 20:00-groep kost €27,50, de
  // 21:30-groep blijft €25 (prijs van het sessietype). Alleen geplande slots
  // zonder eigen prijs; bestaande boekingen houden hun betaalde prijs.
  await runOnce('ambient_early_price_nov2026', async () => {
    await pool.query(`
      UPDATE time_slots ts SET price_cents = 2750
      FROM session_types st
      WHERE ts.session_type_id = st.id AND st.name = 'Ambient Sauna'
        AND ts.start_time = '20:00' AND ts.price_cents IS NULL
        AND ts.is_cancelled = FALSE AND COALESCE(ts.is_private, FALSE) = FALSE
        AND ts.date >= to_char(NOW() AT TIME ZONE 'Europe/Amsterdam', 'YYYY-MM-DD')`);
  });

  await runOnce('ambient_reslot_sept2026', async () => {
    await pool.query(`
      UPDATE bookings b SET time_slot_id = g1.id
      FROM time_slots old
      JOIN session_types st ON st.id = old.session_type_id AND st.name = 'Ambient Sauna'
      JOIN time_slots g1 ON g1.session_type_id = old.session_type_id
                        AND g1.date = old.date AND g1.start_time = '19:00'
      WHERE b.time_slot_id = old.id
        AND old.date BETWEEN '2026-09-19' AND '2026-10-03'
        AND old.start_time IN ('20:20', '21:40')`);
    await pool.query(`
      UPDATE waitlist w SET time_slot_id = g1.id
      FROM time_slots old
      JOIN session_types st ON st.id = old.session_type_id AND st.name = 'Ambient Sauna'
      JOIN time_slots g1 ON g1.session_type_id = old.session_type_id
                        AND g1.date = old.date AND g1.start_time = '19:00'
      WHERE w.time_slot_id = old.id
        AND old.date BETWEEN '2026-09-19' AND '2026-10-03'
        AND old.start_time IN ('20:20', '21:40')
        AND NOT EXISTS (SELECT 1 FROM waitlist w2
                        WHERE w2.user_id = w.user_id AND w2.time_slot_id = g1.id)`);
    await pool.query(`
      DELETE FROM waitlist w USING time_slots ts, session_types st
      WHERE w.time_slot_id = ts.id AND ts.session_type_id = st.id
        AND st.name = 'Ambient Sauna'
        AND ts.date BETWEEN '2026-09-19' AND '2026-10-03'
        AND ts.start_time = '21:40'`);
    await pool.query(`
      DELETE FROM time_slots ts USING session_types st
      WHERE ts.session_type_id = st.id AND st.name = 'Ambient Sauna'
        AND ts.date BETWEEN '2026-09-19' AND '2026-10-03'
        AND ts.start_time = '21:40'`);
    await pool.query(`
      UPDATE time_slots ts SET start_time = '21:30', end_time = '23:00', max_capacity = 14
      FROM session_types st
      WHERE ts.session_type_id = st.id AND st.name = 'Ambient Sauna'
        AND ts.date BETWEEN '2026-09-19' AND '2026-10-03'
        AND ts.start_time = '20:20'`);
    await pool.query(`
      UPDATE time_slots ts SET start_time = '20:00', end_time = '21:20', max_capacity = 14
      FROM session_types st
      WHERE ts.session_type_id = st.id AND st.name = 'Ambient Sauna'
        AND ts.date BETWEEN '2026-09-19' AND '2026-10-03'
        AND ts.start_time = '19:00'`);
  });
  }
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_notes TEXT');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_notes_private TEXT');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS discount_pct INTEGER NOT NULL DEFAULT 0');
  // Vrijwilligers (crew): eigen plek bij reguliere saunasessies gratis
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_volunteer BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query('ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL');
  await pool.query('ALTER TABLE time_slots ADD COLUMN IF NOT EXISTS is_private BOOLEAN DEFAULT FALSE');
  await pool.query('ALTER TABLE time_slots ADD COLUMN IF NOT EXISTS artist TEXT');
  // Speciale editie (bijv. "Singles edition"): vrij label, zichtbaar op de site
  await pool.query('ALTER TABLE time_slots ADD COLUMN IF NOT EXISTS edition TEXT');
  // Boeken dicht voor publiek: slot blijft zichtbaar, maar online boeken en de
  // wachtlijst zijn uit. Admin (walk-in, handmatig) kan nog wel boeken.
  await pool.query('ALTER TABLE time_slots ADD COLUMN IF NOT EXISTS booking_closed BOOLEAN NOT NULL DEFAULT FALSE');
  // Hele sessie uitkopen (groep groter dan 7, slot nog leeg): de boeking claimt
  // alle plekken (group_size = capaciteit); party_size is het echte aantal gasten.
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_buyout BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS party_size INTEGER');
  // Deelannulering (een deel van de groep haakt af), zie utils/partial-cancel.js
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS partial_cancelled INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS partial_kept_cents INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS partial_gift_removed_cents INTEGER NOT NULL DEFAULT 0');
  // Custom sessietypes (bijv. massages), zelf aan te maken in het admin panel:
  // geen saunabezoek (telt niet als bezoek), buiten membership/strippenkaart.
  // Optioneel een externe link: dan boekt de gast via die website en niet bij SOKI.
  await pool.query('ALTER TABLE session_types ADD COLUMN IF NOT EXISTS is_custom BOOLEAN DEFAULT FALSE');
  await pool.query('ALTER TABLE session_types ADD COLUMN IF NOT EXISTS description_nl TEXT');
  await pool.query('ALTER TABLE session_types ADD COLUMN IF NOT EXISTS external_url TEXT');
  // Vast sessietype "Special" voor losse eenmalige sessies (bijv. Aufguss mini
  // masterclass): naam, prijs en capaciteit worden per slot ingesteld.
  await pool.query(`
    INSERT INTO session_types (name, description, duration_min, price_cents, max_capacity, color)
    SELECT 'Special', 'One-off special session. Name, price and capacity are set per slot.', 90, 3500, 15, '#B8860B'
    WHERE NOT EXISTS (SELECT 1 FROM session_types WHERE LOWER(name) = 'special')
  `);
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS checked_in BOOLEAN DEFAULT FALSE');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS kantine_addon_cents INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS kantine_redeemed_at TIMESTAMPTZ');
  // Losse terugbetaling vanuit het admin panel (bijv. na afloop van de sessie):
  // refunded_cents gaat van de omzet af; kantine_refunded haalt het diner uit
  // de Kantine-aantallen en maakt de combi-QR ongeldig.
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS refunded_cents INTEGER NOT NULL DEFAULT 0');
  // Wat SOKI houdt van een geannuleerde boeking (deelrefund of no-show): telt
  // als omzet, zie utils/refunds.js recordKeptRevenue
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS kept_cents INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS kantine_refunded BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminder_sent BOOLEAN DEFAULT FALSE');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS first_visit_thanks_sent BOOLEAN DEFAULT FALSE');
  // AVG: expliciete toestemming voor marketingmail; NULL = geen toestemming
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_opt_in_at TIMESTAMPTZ');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS credits_restored BOOLEAN DEFAULT FALSE');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_community_rate BOOLEAN NOT NULL DEFAULT FALSE');

  // Voorkom dubbele accounts die alleen in hoofdletters verschillen. Bestaande
  // duplicaten mogen de boot niet blokkeren: dan alleen waarschuwen.
  try {
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_idx ON users (LOWER(email))');
  } catch (e) {
    console.warn('users_email_lower_idx niet aangemaakt (bestaande duplicaten?):', e.message);
  }

  // Eenmalige kleurupdate sessietypes (alleen als de oude seed-kleur er nog staat)
  await pool.query(`UPDATE session_types SET color = '#3F6B4A' WHERE name = 'Extended Sauna' AND color = '#4A1C0C'`);
  await pool.query(`UPDATE session_types SET color = '#7A4069' WHERE name = 'Aufguss / Opgieting' AND color = '#6B2E18'`);
  await pool.query(`CREATE TABLE IF NOT EXISTS messages (
    id          SERIAL      PRIMARY KEY,
    user_id     INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject     TEXT        NOT NULL,
    body        TEXT        NOT NULL,
    is_read     BOOLEAN     DEFAULT FALSE,
    created_at  TIMESTAMPTZ DEFAULT NOW()
  )`);
  // Feedbackformulier: berichten van gasten zonder account toestaan
  await pool.query('ALTER TABLE messages ALTER COLUMN user_id DROP NOT NULL');
  await pool.query('ALTER TABLE messages ADD COLUMN IF NOT EXISTS guest_name TEXT');
  await pool.query('ALTER TABLE messages ADD COLUMN IF NOT EXISTS guest_email TEXT');
  await pool.query('ALTER TABLE messages ADD COLUMN IF NOT EXISTS rating INTEGER');
  await pool.query(`CREATE TABLE IF NOT EXISTS message_replies (
    id          SERIAL      PRIMARY KEY,
    message_id  INTEGER     NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    body        TEXT        NOT NULL,
    from_admin  BOOLEAN     NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ DEFAULT NOW()
  )`);
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS waiver_signed_at TIMESTAMPTZ');

  // E-mailverificatie; bestaande accounts worden eenmalig als geverifieerd
  // gemarkeerd zodat alleen nieuwe registraties de code-flow doorlopen
  const { rows: evCol } = await pool.query(
    "SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'email_verified_at'"
  );
  if (!evCol[0]) {
    await pool.query('ALTER TABLE users ADD COLUMN email_verified_at TIMESTAMPTZ');
    await pool.query('UPDATE users SET email_verified_at = NOW()');
  }
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS verify_code TEXT');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS verify_code_expires TIMESTAMPTZ');

  await pool.query(`CREATE TABLE IF NOT EXISTS waitlist (
    id           SERIAL      PRIMARY KEY,
    user_id      INTEGER     NOT NULL REFERENCES users(id),
    time_slot_id INTEGER     NOT NULL REFERENCES time_slots(id),
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    notified_at  TIMESTAMPTZ,
    UNIQUE(user_id, time_slot_id)
  )`);
  await pool.query('ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS group_size INTEGER NOT NULL DEFAULT 1');
  await pool.query('ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS total_cents INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS stripe_payment_intent_id TEXT');
  await pool.query("ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS stripe_payment_status TEXT DEFAULT 'pending'");
  await pool.query('ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS claimed_booking_id INTEGER REFERENCES bookings(id)');

  await pool.query(`CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token      TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS subscription_plans (
    id              SERIAL PRIMARY KEY,
    name            TEXT NOT NULL,
    credits_per_month INTEGER,
    price_cents     INTEGER NOT NULL,
    stripe_price_id TEXT,
    is_active       BOOLEAN DEFAULT TRUE,
    created_at      TIMESTAMPTZ DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS subscriptions (
    id                      SERIAL PRIMARY KEY,
    user_id                 INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_id                 INTEGER NOT NULL REFERENCES subscription_plans(id),
    status                  TEXT NOT NULL DEFAULT 'active',
    credits_remaining       NUMERIC(6,1),
    credits_reset_at        TIMESTAMPTZ,
    stripe_subscription_id  TEXT UNIQUE,
    stripe_customer_id      TEXT,
    current_period_end      TIMESTAMPTZ,
    cancel_at_period_end    BOOLEAN DEFAULT FALSE,
    created_at              TIMESTAMPTZ DEFAULT NOW()
  )`);
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS credits_used INTEGER DEFAULT 0');
  // Halve credits (Ambient/Aufguss = 1,5) vereisen decimale kolommen
  await pool.query('ALTER TABLE subscriptions ALTER COLUMN credits_remaining TYPE NUMERIC(6,1)');
  await pool.query('ALTER TABLE bookings ALTER COLUMN credits_used TYPE NUMERIC(6,1)');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS hold_until TIMESTAMPTZ');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_walkin BOOLEAN DEFAULT FALSE');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS pending_gift_card_id INTEGER');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS pending_milestone_id INTEGER');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS pending_discount_cents INTEGER');
  // Permanent record van ingewisselde cadeaubon per boeking, zodat het saldo
  // teruggestort kan worden bij annulering
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS applied_gift_card_id INTEGER');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS applied_gift_discount_cents INTEGER');
  // token_version makes JWTs revocable: bump it and all outstanding tokens die
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0');

  // Append-only security audit log - never UPDATE or DELETE rows in this table
  await pool.query(`CREATE TABLE IF NOT EXISTS audit_log (
    id          SERIAL      PRIMARY KEY,
    at          TIMESTAMPTZ DEFAULT NOW(),
    actor_type  TEXT,
    actor_id    INTEGER,
    actor_email TEXT,
    action      TEXT        NOT NULL,
    target      TEXT,
    detail      TEXT,
    ip          TEXT
  )`);
  await pool.query('ALTER TABLE time_slots ADD COLUMN IF NOT EXISTS price_cents INTEGER');
  await pool.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ');
  await pool.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS pause_resumes_at TIMESTAMPTZ');
  // Werkelijke einddatum na opzegging; wijkt af van current_period_end bij een
  // opzegging binnen de minimale looptijd van 3 maanden (cancel_at in Stripe)
  await pool.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ');
  // Start van de lopende creditperiode: credits van een vorige maand worden bij
  // annuleren niet teruggezet (geen rollover, dus ook niet via de achterdeur)
  await pool.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS period_started_at TIMESTAMPTZ');
  // Eerste incasso (SEPA) nog onderweg: tot die binnen is geen boekrecht, ook
  // niet als Stripe het abonnement intussen al als 'active' doorgeeft
  await pool.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS awaiting_first_payment BOOLEAN NOT NULL DEFAULT FALSE');
  // Met welk membership een boeking is betaald (ook Unlimited, 0 credits):
  // nodig om boekingen ná de einddatum van een opgezegd membership te vinden
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS subscription_id INTEGER');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS credits_deducted_at TIMESTAMPTZ');
  // Ingewisselde mijlpaalcode, zodat die bij volledige annulering weer vrijkomt
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS applied_milestone_id INTEGER');
  // Refundpercentage dat bij de annulering gold (klant-tier, of admin-keuze):
  // een betaling die daarna alsnog binnenkomt (SEPA/iDEAL 'processing') wordt
  // volgens datzelfde percentage terugbetaald, niet automatisch 100%
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancel_refund_pct INTEGER');
  // Reden van een annulering. 'unpaid' = boeking is nooit afgerond (betaling
  // niet voltooid, vervangen door een nieuwere poging of hold verlopen); dat is
  // géén echte annulering en telt niet mee in de annuleringscijfers.
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancel_reason TEXT');
  // Inhaalslag bij elke start (idempotent): actieve memberships waarvan de
  // periode al is doorgeschoven maar de credits nog niet voor die periode zijn
  // aangevuld (bijv. omdat de SEPA-incasso nog liep). Zelfde regel als
  // renewSubscriptionCredits: plan-credits, + 0,5 alleen bij een saldo van precies 0,5.
  const { rowCount: caughtUp } = await pool.query(`
    UPDATE subscriptions s
    SET credits_remaining = p.credits_per_month + CASE WHEN s.credits_remaining = 0.5 THEN 0.5 ELSE 0 END,
        period_started_at = s.credits_reset_at,
        credits_reset_at = s.current_period_end
    FROM subscription_plans p
    WHERE p.id = s.plan_id AND p.credits_per_month IS NOT NULL
      AND s.status = 'active' AND NOT COALESCE(s.awaiting_first_payment, FALSE)
      AND s.credits_reset_at IS NOT NULL AND s.current_period_end IS NOT NULL
      AND s.credits_reset_at < s.current_period_end - INTERVAL '1 day'
      AND s.credits_reset_at <= NOW()
  `);
  if (caughtUp) console.log(`✓ Credits aangevuld voor ${caughtUp} membership(s) met een doorgeschoven periode`);
  // Bestaande data: geannuleerde boekingen die nooit bevestigd of betaald zijn
  await runOnce('booking_unpaid_backfill_nov2026', async () => {
    await pool.query(`
      UPDATE bookings SET cancel_reason = 'unpaid'
      WHERE status = 'cancelled' AND cancel_reason IS NULL
        AND cancel_refund_pct IS NULL
        AND COALESCE(confirmation_sent, FALSE) = FALSE
        AND COALESCE(checked_in, FALSE) = FALSE
        AND COALESCE(credits_used, 0) = 0
        AND (stripe_payment_status IS NULL OR stripe_payment_status LIKE 'requires_%' OR stripe_payment_status = 'canceled')`);
  });
  // E-mailwijziging van een Google-account (geen wachtwoord om mee te
  // bevestigen): het nieuwe adres gaat pas in na bevestiging met de code die
  // naar dat nieuwe adres is gestuurd
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email TEXT');
  // Backfill: membership-boekingen van vóór de subscription_id-kolom koppelen
  // aan het lopende membership van de gebruiker (credits van het abonnement,
  // of Unlimited: bevestigd zonder Stripe-betaling en zonder credits).
  // Idempotent: raakt alleen rijen zonder koppeling.
  await pool.query(`
    UPDATE bookings b
    SET subscription_id = s.id
    FROM subscriptions s
    JOIN subscription_plans p ON p.id = s.plan_id
    WHERE b.subscription_id IS NULL
      AND b.user_id = s.user_id
      AND s.status IN ('active', 'past_due', 'paused')
      AND b.status = 'confirmed'
      AND b.punch_pass_id IS NULL
      AND COALESCE(b.is_walkin, FALSE) = FALSE
      AND b.created_at >= s.created_at
      AND (
        COALESCE(b.credits_used, 0) > 0
        OR (p.credits_per_month IS NULL AND COALESCE(b.credits_used, 0) = 0
            AND b.stripe_payment_status = 'succeeded' AND b.stripe_payment_intent_id IS NULL)
      )
  `);

  // Strippenkaart: losse creditbundels (eenmalige aankoop, geen abonnement)
  await pool.query(`CREATE TABLE IF NOT EXISTS punch_pass_bundles (
    id          SERIAL PRIMARY KEY,
    name        TEXT NOT NULL,
    credits     NUMERIC(6,1) NOT NULL,
    price_cents INTEGER NOT NULL,
    is_active   BOOLEAN DEFAULT TRUE,
    created_at  TIMESTAMPTZ DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS punch_passes (
    id                       SERIAL PRIMARY KEY,
    user_id                  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bundle_name              TEXT NOT NULL,
    credits                  NUMERIC(6,1) NOT NULL,
    credits_remaining        NUMERIC(6,1) NOT NULL,
    price_cents              INTEGER NOT NULL,
    stripe_payment_intent_id TEXT UNIQUE,
    expires_at               TIMESTAMPTZ NOT NULL,
    created_at               TIMESTAMPTZ DEFAULT NOW()
  )`);
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS punch_pass_id INTEGER REFERENCES punch_passes(id)');
  await pool.query('ALTER TABLE punch_passes ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ');
  // Werkelijk via Stripe betaald bedrag bij hybride creditsboekingen (voor de omzetstatistieken)
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid_cents INTEGER');

  // Kortingscodes (admin-beheerd): vast bedrag óf percentage, voor boekingen en/of strippenkaart
  await pool.query(`CREATE TABLE IF NOT EXISTS discount_codes (
    id                SERIAL PRIMARY KEY,
    code              TEXT UNIQUE NOT NULL,
    discount_pct      INTEGER,
    discount_cents    INTEGER,
    applies_to        TEXT NOT NULL DEFAULT 'both',
    valid_until       DATE,
    max_uses          INTEGER,
    use_count         INTEGER NOT NULL DEFAULT 0,
    once_per_customer BOOLEAN NOT NULL DEFAULT FALSE,
    is_active         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at        TIMESTAMPTZ DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS discount_code_uses (
    id            SERIAL PRIMARY KEY,
    code_id       INTEGER NOT NULL REFERENCES discount_codes(id),
    user_id       INTEGER NOT NULL REFERENCES users(id),
    booking_id    INTEGER REFERENCES bookings(id),
    punch_pass_id INTEGER REFERENCES punch_passes(id),
    created_at    TIMESTAMPTZ DEFAULT NOW()
  )`);
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS pending_discount_code_id INTEGER REFERENCES discount_codes(id)');
  // Eenmalige correctie: testaankoop van Tobias die vóór de refunded_at-kolom via Stripe is terugbetaald
  await pool.query(`
    UPDATE punch_passes SET refunded_at = NOW(), credits_remaining = 0
    WHERE stripe_payment_intent_id = 'pi_3UD3ENHCJKqTExAc1G5fiAkX' AND refunded_at IS NULL
  `);

  await pool.query(`CREATE TABLE IF NOT EXISTS staff_users (
    id            SERIAL      PRIMARY KEY,
    name          TEXT        NOT NULL,
    email         TEXT        UNIQUE NOT NULL,
    password_hash TEXT        NOT NULL,
    is_active     BOOLEAN     DEFAULT TRUE,
    perm_revenue   BOOLEAN    DEFAULT FALSE,
    perm_bookings  BOOLEAN    DEFAULT FALSE,
    perm_slots     BOOLEAN    DEFAULT FALSE,
    perm_generate  BOOLEAN    DEFAULT FALSE,
    perm_schedule  BOOLEAN    DEFAULT TRUE,
    perm_customers BOOLEAN    DEFAULT FALSE,
    perm_messages  BOOLEAN    DEFAULT FALSE,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  )`);
  // Ná de CREATE: op een verse database bestaat staff_users hierboven nog niet
  await pool.query('ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0');
  // Per pagina toegang geven. Scannen kon al iedere medewerker, dus standaard aan.
  await pool.query('ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS perm_scan BOOLEAN DEFAULT TRUE');
  for (const col of ['perm_walkin', 'perm_subscriptions', 'perm_giftcards', 'perm_discounts'])
    await pool.query(`ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS ${col} BOOLEAN DEFAULT FALSE`);

  await pool.query(`CREATE TABLE IF NOT EXISTS user_milestones (
    id           SERIAL PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    milestone    INTEGER NOT NULL,
    achieved_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    promo_code   TEXT,
    redeemed_at  TIMESTAMPTZ,
    UNIQUE(user_id, milestone)
  )`);
  await pool.query(`ALTER TABLE user_milestones ADD COLUMN IF NOT EXISTS redeemed_at TIMESTAMPTZ`);

  await pool.query(`CREATE TABLE IF NOT EXISTS gift_cards (
    id                       SERIAL      PRIMARY KEY,
    code                     TEXT        UNIQUE NOT NULL,
    initial_amount_cents     INTEGER     NOT NULL,
    remaining_amount_cents   INTEGER     NOT NULL,
    purchaser_name           TEXT        NOT NULL,
    purchaser_email          TEXT        NOT NULL,
    recipient_name           TEXT        NOT NULL,
    recipient_email          TEXT        NOT NULL,
    message                  TEXT,
    stripe_payment_intent_id TEXT,
    status                   TEXT        NOT NULL DEFAULT 'pending',
    created_at               TIMESTAMPTZ DEFAULT NOW(),
    expires_at               TIMESTAMPTZ NOT NULL
  )`);
  // Volledig terugbetaalde cadeaubon: telt niet meer als verkoop
  await pool.query('ALTER TABLE gift_cards ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ');

  // Aufguss-logboek: welke opgieting (Lukes nummering) er bij een Aufguss-slot
  // is gedaan/gepland. Puur intern - komt nooit in publieke endpoints.
  await pool.query(`CREATE TABLE IF NOT EXISTS aufguss_log (
    time_slot_id INTEGER     PRIMARY KEY REFERENCES time_slots(id) ON DELETE CASCADE,
    variant      TEXT        NOT NULL,
    updated_by   TEXT,
    updated_at   TIMESTAMPTZ DEFAULT NOW()
  )`);

  // Dagnotities op het rooster: één notitie per dag, leesbaar voor iedereen
  // met rooster-toegang (admin schrijft)
  await pool.query(`CREATE TABLE IF NOT EXISTS schedule_notes (
    date       VARCHAR(10) PRIMARY KEY,
    note       TEXT        NOT NULL,
    updated_by TEXT,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);

  // Buddy's: wederzijdse koppeling tussen members (AVG: boekingen pas zichtbaar
  // na acceptatie door beide kanten)
  await pool.query(`CREATE TABLE IF NOT EXISTS buddies (
    id           SERIAL PRIMARY KEY,
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status       TEXT NOT NULL DEFAULT 'pending',
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    accepted_at  TIMESTAMPTZ,
    UNIQUE(requester_id, addressee_id),
    CHECK (requester_id <> addressee_id)
  )`);

  // Eenmalige datamigraties: draaien exact één keer, ook na herstarts.
  // Nu pas uitvoeren: alle tabellen waar ze naar verwijzen bestaan inmiddels.
  await runSept2026Migrations();

  // Banken vergroot (sept 2026): alle al ingeplande sessies naar 15 plekken,
  // Ambient naar 14. Eenmalig, zodat handmatige aanpassingen daarna blijven staan.
  const { rows: capFlag } = await pool.query(
    `INSERT INTO migration_flags (name) VALUES ('capacity_15_sept2026') ON CONFLICT (name) DO NOTHING RETURNING name`);
  if (capFlag.length) {
    await pool.query(`
      UPDATE time_slots ts SET max_capacity = CASE WHEN st.name = 'Ambient Sauna' THEN 14 ELSE 15 END
      FROM session_types st
      WHERE st.id = ts.session_type_id
        AND ts.date >= '2026-09-25'
        AND ts.is_cancelled = FALSE AND ts.is_private = FALSE
        AND ts.max_capacity IS NOT NULL`);
  }

  // Veelgebruikte lookups (bezetting per slot, boekingen per klant) hadden
  // geen enkele index - elke capaciteitscheck was een volledige table scan.
  await pool.query('CREATE INDEX IF NOT EXISTS bookings_time_slot_id_idx ON bookings (time_slot_id)');
  await pool.query('CREATE INDEX IF NOT EXISTS bookings_user_id_idx ON bookings (user_id)');
  await pool.query('CREATE INDEX IF NOT EXISTS bookings_payment_intent_idx ON bookings (stripe_payment_intent_id)');
  // Analytics filteren op datum/status: zonder index groeit elke dashboardload mee met de historie
  await pool.query('CREATE INDEX IF NOT EXISTS time_slots_date_idx ON time_slots (date)');
  await pool.query('CREATE INDEX IF NOT EXISTS bookings_status_idx ON bookings (status)');
  await pool.query('CREATE INDEX IF NOT EXISTS bookings_created_at_idx ON bookings (created_at)');
  await pool.query('CREATE INDEX IF NOT EXISTS discount_code_uses_booking_idx ON discount_code_uses (booking_id)');

  // Betaalde membershipfacturen (utils/membership-revenue.js): omzet en echte MRR
  await pool.query(`CREATE TABLE IF NOT EXISTS membership_payments (
    id                       SERIAL      PRIMARY KEY,
    stripe_invoice_id        TEXT        UNIQUE NOT NULL,
    stripe_subscription_id   TEXT        NOT NULL,
    subscription_id          INTEGER,
    stripe_payment_intent_id TEXT,
    amount_cents             INTEGER     NOT NULL,
    refunded_cents           INTEGER     NOT NULL DEFAULT 0,
    billing_reason           TEXT,
    paid_at                  TIMESTAMPTZ NOT NULL
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS membership_payments_paid_at_idx ON membership_payments (paid_at)');
  await pool.query('CREATE INDEX IF NOT EXISTS membership_payments_pi_idx ON membership_payments (stripe_payment_intent_id)');

  // Max 1 lopend abonnement per gebruiker - afgedwongen op DB-niveau zodat twee
  // parallel afgeronde Checkout-sessies nooit allebei een abonnement opleveren.
  try {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_one_active_per_user_idx
      ON subscriptions (user_id) WHERE status IN ('active', 'past_due')`);
  } catch (e) {
    console.warn('subscriptions_one_active_per_user_idx niet aangemaakt (bestaande dubbelen?):', e.message);
  }

  // Uitgelicht (specials-slider op de homepage + losse infopagina per item),
  // beheerd in het admin panel. Foto staat in de database (Railway heeft geen
  // blijvende schijf); image_path is een alternatief: een bestaande /images-foto.
  await pool.query(`CREATE TABLE IF NOT EXISTS highlights (
    id               SERIAL      PRIMARY KEY,
    slug             TEXT        UNIQUE NOT NULL,
    title_nl         TEXT        NOT NULL,
    title_en         TEXT,
    label_nl         TEXT,
    label_en         TEXT,
    teaser_nl        TEXT,
    teaser_en        TEXT,
    body_nl          TEXT,
    body_en          TEXT,
    cta_label_nl     TEXT,
    cta_label_en     TEXT,
    cta_url          TEXT,
    image            BYTEA,
    image_type       TEXT,
    image_path       TEXT,
    image_updated_at TIMESTAMPTZ,
    sort_order       INTEGER     NOT NULL DEFAULT 0,
    is_active        BOOLEAN     NOT NULL DEFAULT TRUE,
    created_at       TIMESTAMPTZ DEFAULT NOW(),
    updated_at       TIMESTAMPTZ DEFAULT NOW()
  )`);
  // Tweede foto naast de uitleg op de infopagina
  await pool.query('ALTER TABLE highlights ADD COLUMN IF NOT EXISTS body_image BYTEA');
  await pool.query('ALTER TABLE highlights ADD COLUMN IF NOT EXISTS body_image_type TEXT');
  await pool.query('ALTER TABLE highlights ADD COLUMN IF NOT EXISTS body_image_updated_at TIMESTAMPTZ');
  // Drie voorbeelden om mee te beginnen, nog onzichtbaar (eenmalig; daarna
  // volledig in het admin te beheren)
  const { rows: hlSeed } = await pool.query(
    `INSERT INTO migration_flags (name) VALUES ('highlights_seed_v1') ON CONFLICT (name) DO NOTHING RETURNING name`);
  if (hlSeed.length) {
    const seeds = [
      ['massage', 'Massage', 'Massage', 'Nieuw', 'New',
       'Laat je na je saunasessie masseren door onze masseur. Pure ontspanning, van top tot teen.',
       'Get a massage after your sauna session. Pure relaxation, head to toe.',
       'Combineer je saunabezoek met een massage.\n\nVul hier meer informatie in: wie de masseur is, welke soorten massage er zijn, hoe lang een behandeling duurt en wat het kost.',
       'Combine your sauna visit with a massage.\n\nAdd more information here: who the masseur is, which types of massage are offered, how long a treatment takes and what it costs.',
       'Bekijk beschikbaarheid', 'Check availability', '/sessions.html', '/images/lounge-interior.jpg', 1],
      ['singles-sauna', 'Singles Sauna', 'Singles Sauna', 'Elke vrijdag', 'Every Friday',
       'Een sauna-avond voor singles: ontmoet nieuwe mensen in een ontspannen, warme setting.',
       'A sauna evening for singles: meet new people in a relaxed, warm setting.',
       'Elke vrijdag is de sauna er voor singles.\n\nVul hier meer informatie in: hoe de avond verloopt, voor wie het is en wat je kunt verwachten.',
       'Every Friday the sauna is all about singles.\n\nAdd more information here: how the evening works, who it is for and what to expect.',
       'Boek een plek', 'Book a spot', '/sessions.html', '/images/social-sauna.jpg', 2],
      ['ambient-sauna', 'Ambient Sauna', 'Ambient Sauna', 'Met DJ', 'With DJ',
       'Een DJ verandert de sauna in een luisterlounge. Drie uur warmte, muziek en rust.',
       'A DJ turns the sauna into a listening lounge. Three hours of warmth, music and calm.',
       'Tijdens Ambient Sauna draait een DJ een rustige set.\n\nVul hier meer informatie in: de artiesten, hoe de avond is opgebouwd en wat je mee moet nemen.',
       'During Ambient Sauna a DJ plays a calm set.\n\nAdd more information here: the artists, how the evening is structured and what to bring.',
       'Bekijk het programma', 'View the programme', '/sessions.html', '/images/sauna-stones.jpg', 3],
    ];
    for (const r of seeds) {
      await pool.query(`INSERT INTO highlights (slug, title_nl, title_en, label_nl, label_en, teaser_nl, teaser_en, body_nl, body_en,
        cta_label_nl, cta_label_en, cta_url, image_path, sort_order, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,FALSE)
        ON CONFLICT (slug) DO NOTHING`, r);
    }
  }

  // Personeelsrooster (routes/roster.js). Het standaardrooster (roster_template)
  // wordt per week omgezet in losse diensten (roster_shifts); daarna staat een
  // week vast, zodat het archief en de urentelling niet achteraf veranderen.
  await pool.query(`CREATE TABLE IF NOT EXISTS roster_people (
    id         SERIAL  PRIMARY KEY,
    name       TEXT    NOT NULL,
    role       TEXT    NOT NULL DEFAULT 'werknemer',   -- eigenaar | werknemer | vrijwilliger
    color      TEXT    NOT NULL DEFAULT '#C4704A',
    is_active  BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 0
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS roster_template (
    id         SERIAL  PRIMARY KEY,
    person_id  INTEGER NOT NULL REFERENCES roster_people(id) ON DELETE CASCADE,
    weekday    INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),   -- 1 = maandag
    start_time TEXT    NOT NULL,
    end_time   TEXT    NOT NULL,
    note       TEXT
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS roster_weeks (
    week_start     TEXT PRIMARY KEY,                -- maandag, 'YYYY-MM-DD'
    away_person_id INTEGER REFERENCES roster_people(id) ON DELETE SET NULL,
    generated_at   TIMESTAMPTZ DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS roster_shifts (
    id                 SERIAL  PRIMARY KEY,
    date               TEXT    NOT NULL,
    person_id          INTEGER NOT NULL REFERENCES roster_people(id) ON DELETE CASCADE,
    -- Voor wie de dienst in het standaardrooster stond: bij vakantie gaat
    -- person_id naar de ander, en terug als de vakantie weer uit gaat
    original_person_id INTEGER REFERENCES roster_people(id) ON DELETE SET NULL,
    start_time         TEXT    NOT NULL,
    end_time           TEXT    NOT NULL,
    note               TEXT,
    from_template      BOOLEAN NOT NULL DEFAULT FALSE
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS roster_shifts_date_idx ON roster_shifts (date)');
  // Uren per week die tijdens afwezigheid toch doorlopen (bijv. marketing op vakantie)
  await pool.query('ALTER TABLE roster_extra ADD COLUMN IF NOT EXISTS hours_when_absent NUMERIC(5,2) NOT NULL DEFAULT 0');
  // Afwezigheid (vakantie) op specifieke data: diensten gaan naar cover_person_id
  await pool.query(`CREATE TABLE IF NOT EXISTS roster_absences (
    id              SERIAL  PRIMARY KEY,
    person_id       INTEGER NOT NULL REFERENCES roster_people(id) ON DELETE CASCADE,
    start_date      TEXT    NOT NULL,
    end_date        TEXT    NOT NULL,
    cover_person_id INTEGER REFERENCES roster_people(id) ON DELETE SET NULL,
    note            TEXT
  )`);
  // Vakantieweken uit de eerste versie (knop per week) omzetten naar afwezigheid
  const { rows: absMig } = await pool.query(
    `INSERT INTO migration_flags (name) VALUES ('roster_away_weeks_to_absences') ON CONFLICT (name) DO NOTHING RETURNING name`);
  if (absMig.length) {
    await pool.query(`
      INSERT INTO roster_absences (person_id, start_date, end_date, cover_person_id)
      SELECT w.away_person_id, w.week_start, TO_CHAR(w.week_start::date + 6, 'YYYY-MM-DD'),
             (SELECT p.id FROM roster_people p WHERE p.role = 'eigenaar' AND p.is_active AND p.id <> w.away_person_id ORDER BY p.sort_order, p.id LIMIT 1)
      FROM roster_weeks w WHERE w.away_person_id IS NOT NULL`);
    await pool.query('UPDATE roster_weeks SET away_person_id = NULL');
  }
  // Vaste uren naast de vloer (bijv. marketing, onderhoud, programma), per week
  await pool.query(`CREATE TABLE IF NOT EXISTS roster_extra (
    id             SERIAL  PRIMARY KEY,
    person_id      INTEGER NOT NULL REFERENCES roster_people(id) ON DELETE CASCADE,
    label          TEXT    NOT NULL,
    hours_per_week NUMERIC(5,2) NOT NULL CHECK (hours_per_week >= 0 AND hours_per_week <= 80)
  )`);
  const { rows: rosterSeed } = await pool.query(
    `INSERT INTO migration_flags (name) VALUES ('roster_people_seed_v1') ON CONFLICT (name) DO NOTHING RETURNING name`);
  if (rosterSeed.length) {
    await pool.query(`INSERT INTO roster_people (name, role, color, sort_order) VALUES
      ('Tobias', 'eigenaar', '#D94D1A', 1), ('Luke', 'eigenaar', '#4A1C0C', 2)`);
  }

  await seedSessionTypes();
  await seedTimeSlots();
  await seedAdmin();
  await seedSubscriptionPlans();
  await seedPunchPassBundles();
  await migrateUnlimitedPrice();
  await migratePlanNames();
  await migrateWeeklyPrice();
  console.log('✓ Database ready (PostgreSQL)');
}

// ─── Query helpers ────────────────────────────────────────────────────────────

const queries = {

  // Session types
  getSessionTypes: async () => {
    const { rows } = await pool.query('SELECT * FROM session_types WHERE is_active = TRUE ORDER BY price_cents');
    return rows;
  },

  getSessionTypeById: async (id) => {
    const { rows } = await pool.query('SELECT * FROM session_types WHERE id = $1', [id]);
    return rows[0] || null;
  },

  // ─── Uitgelicht (highlights) ───
  // Lijst zonder de fotobytes; has_image/image_version voor de foto-URL
  listHighlights: async ({ activeOnly }) => {
    const { rows } = await pool.query(`
      SELECT id, slug, title_nl, title_en, label_nl, label_en, teaser_nl, teaser_en, body_nl, body_en,
             cta_label_nl, cta_label_en, cta_url, image_path, sort_order, is_active,
             (image IS NOT NULL) AS has_image, EXTRACT(EPOCH FROM image_updated_at)::bigint AS image_version,
             (body_image IS NOT NULL) AS has_body_image, EXTRACT(EPOCH FROM body_image_updated_at)::bigint AS body_image_version
      FROM highlights ${activeOnly ? 'WHERE is_active' : ''}
      ORDER BY sort_order, id`);
    return rows;
  },

  // kind 'body' = de foto naast de uitleg, anders de hoofdfoto
  getHighlightImage: async (id, kind) => {
    const q = kind === 'body'
      ? 'SELECT body_image AS image, body_image_type AS image_type FROM highlights WHERE id = $1 AND body_image IS NOT NULL'
      : 'SELECT image, image_type FROM highlights WHERE id = $1 AND image IS NOT NULL';
    const { rows } = await pool.query(q, [id]);
    return rows[0] || null;
  },

  saveHighlight: async (id, f) => {
    const cols = ['slug', 'title_nl', 'title_en', 'label_nl', 'label_en', 'teaser_nl', 'teaser_en', 'body_nl', 'body_en',
      'cta_label_nl', 'cta_label_en', 'cta_url', 'image_path', 'sort_order', 'is_active'];
    const vals = cols.map(c => f[c]);
    let row;
    if (id) {
      const { rows } = await pool.query(
        `UPDATE highlights SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING id`,
        [id, ...vals]);
      row = rows[0];
    } else {
      const { rows } = await pool.query(
        `INSERT INTO highlights (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING id`, vals);
      row = rows[0];
    }
    if (row && f.image !== undefined) {
      // null = foto verwijderen, Buffer = nieuwe foto
      await pool.query('UPDATE highlights SET image = $2, image_type = $3, image_updated_at = NOW() WHERE id = $1',
        [row.id, f.image, f.image ? f.image_type : null]);
    }
    if (row && f.body_image !== undefined) {
      await pool.query('UPDATE highlights SET body_image = $2, body_image_type = $3, body_image_updated_at = NOW() WHERE id = $1',
        [row.id, f.body_image, f.body_image ? f.body_image_type : null]);
    }
    return row || null;
  },

  deleteHighlight: async (id) => {
    const { rowCount } = await pool.query('DELETE FROM highlights WHERE id = $1', [id]);
    return rowCount > 0;
  },

  getAllSessionTypes: async () => {
    const { rows } = await pool.query('SELECT * FROM session_types ORDER BY price_cents');
    return rows;
  },

  // Custom sessietypes (admin): alleen deze zijn via het admin panel aan te
  // maken en te wijzigen; de vaste types hangen op naam aan bestaande logica.
  createCustomSessionType: async (t) => {
    const { rows } = await pool.query(`
      INSERT INTO session_types (name, description, description_nl, duration_min, price_cents, max_capacity, color, is_active, is_custom, external_url)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9) RETURNING *`,
      [t.name, t.description, t.description_nl, t.duration_min, t.price_cents, t.max_capacity, t.color, t.is_active, t.external_url]);
    return rows[0];
  },

  updateCustomSessionType: async (id, t) => {
    const { rows } = await pool.query(`
      UPDATE session_types
         SET name = $2, description = $3, description_nl = $4, duration_min = $5, price_cents = $6,
             max_capacity = $7, color = $8, is_active = $9, external_url = $10
       WHERE id = $1 AND is_custom = TRUE RETURNING *`,
      [id, t.name, t.description, t.description_nl, t.duration_min, t.price_cents, t.max_capacity, t.color, t.is_active, t.external_url]);
    return rows[0] || null;
  },

  // Time slots
  getSlotsForMonth: async (sessionTypeId, year, month) => {
    const from = `${year}-${String(month).padStart(2, '0')}-01`;
    const to   = `${year}-${String(month).padStart(2, '0')}-31`;
    const { rows } = await pool.query(`
      SELECT ts.id, ts.session_type_id, ts.date, ts.start_time, ts.end_time,
             ts.max_capacity, ts.is_cancelled, ts.is_private, ts.artist, ts.edition, ts.booking_closed,
             st.name         AS session_name,
             st.color        AS type_color,
             st.is_custom,
             CASE WHEN st.is_custom THEN st.description    END AS type_description,
             CASE WHEN st.is_custom THEN st.description_nl END AS type_description_nl,
             CASE WHEN st.is_custom THEN st.external_url   END AS external_url,
             COALESCE(ts.price_cents, st.price_cents)  AS price_cents,
             st.max_capacity AS type_capacity,
             COALESCE(SUM(CASE WHEN b.status != 'cancelled' AND (b.hold_until IS NULL OR b.hold_until > NOW()) THEN b.group_size ELSE 0 END), 0)::int AS booked,
             COALESCE(SUM(CASE WHEN b.status != 'cancelled' AND (b.hold_until IS NULL OR b.hold_until > NOW()) AND b.is_community_rate THEN 1 ELSE 0 END), 0)::int AS community_booked
      FROM time_slots ts
      JOIN session_types st ON st.id = ts.session_type_id
      LEFT JOIN bookings b ON b.time_slot_id = ts.id
      WHERE ($1::int IS NULL OR ts.session_type_id = $1)
        AND ts.date BETWEEN $2 AND $3
        AND ts.is_cancelled = FALSE
        AND ts.is_private = FALSE
        AND ts.booking_closed = FALSE
      GROUP BY ts.id, st.id
      ORDER BY ts.date, ts.start_time
    `, [sessionTypeId, from, to]);
    return rows;
  },

  getSlotById: async (id) => {
    const { rows } = await pool.query(`
      SELECT ts.*,
             st.name         AS session_name,
             st.is_custom,
             st.external_url,
             COALESCE(ts.price_cents, st.price_cents)  AS price_cents,
             st.max_capacity AS type_capacity,
             COALESCE(SUM(CASE WHEN b.status != 'cancelled' AND (b.hold_until IS NULL OR b.hold_until > NOW()) THEN b.group_size ELSE 0 END), 0)::int AS booked,
             COALESCE(SUM(CASE WHEN b.status != 'cancelled' AND (b.hold_until IS NULL OR b.hold_until > NOW()) AND b.is_community_rate THEN 1 ELSE 0 END), 0)::int AS community_booked
      FROM time_slots ts
      JOIN session_types st ON st.id = ts.session_type_id
      LEFT JOIN bookings b ON b.time_slot_id = ts.id
      WHERE ts.id = $1
      GROUP BY ts.id, st.id
    `, [id]);
    return rows[0] || null;
  },

  // Users
  getUserByEmail: async (email) => {
    // Case-insensitief: bestaande accounts kunnen met hoofdletters zijn opgeslagen
    const { rows } = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    return rows[0] || null;
  },

  getUserById: async (id) => {
    const { rows } = await pool.query('SELECT id, name, email, created_at, waiver_signed_at, email_verified_at, discount_pct, is_volunteer, marketing_opt_in_at, pending_email, (password_hash IS NOT NULL) AS has_password FROM users WHERE id = $1', [id]);
    return rows[0] || null;
  },

  // Voor gevoelige acties (e-mail wijzigen): inclusief password_hash
  getUserCredentials: async (id) => {
    const { rows } = await pool.query('SELECT id, name, email, password_hash, google_id, marketing_opt_in_at, pending_email FROM users WHERE id = $1', [id]);
    return rows[0] || null;
  },

  setPendingEmail: async (userId, email) => {
    await pool.query('UPDATE users SET pending_email = $2 WHERE id = $1', [userId, email]);
  },

  // Bevestigd nieuw adres doorvoeren. Retourneert { email } of null (geen
  // wijziging open) of { conflict: true } als het adres intussen bezet is.
  applyPendingEmail: async (userId) => {
    try {
      const { rows } = await pool.query(
        `UPDATE users SET email = pending_email, pending_email = NULL, email_verified_at = NOW()
         WHERE id = $1 AND pending_email IS NOT NULL RETURNING email`,
        [userId]
      );
      return rows[0] || null;
    } catch (err) {
      if (err.code !== '23505') throw err;
      await pool.query('UPDATE users SET pending_email = NULL WHERE id = $1', [userId]);
      return { conflict: true };
    }
  },

  // Nieuw adres = opnieuw verifiëren; retourneert false bij een e-mailconflict
  updateUserEmail: async (userId, email) => {
    try {
      await pool.query('UPDATE users SET email = $2, email_verified_at = NULL WHERE id = $1', [userId, email]);
      return true;
    } catch (err) {
      if (err.code === '23505') return false; // adres al in gebruik
      throw err;
    }
  },

  // Marketingtoestemming: eerste opt-in-datum blijft bewaard (bewijs van
  // toestemming); opt-out wist hem weer.
  setMarketingOptIn: async (userId, optIn) => {
    const { rows } = await pool.query(
      optIn
        ? 'UPDATE users SET marketing_opt_in_at = COALESCE(marketing_opt_in_at, NOW()) WHERE id = $1 RETURNING marketing_opt_in_at'
        : 'UPDATE users SET marketing_opt_in_at = NULL WHERE id = $1 RETURNING marketing_opt_in_at',
      [userId]
    );
    return rows[0] ? rows[0].marketing_opt_in_at : null;
  },

  createUser: async (name, email, passwordHash) => {
    const { rows } = await pool.query(
      'INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id',
      [name, email, passwordHash]
    );
    return rows[0]; // { id }
  },

  findOrCreateUserByGoogle: async (googleId, email, name) => {
    // 1. Find by google_id
    let { rows } = await pool.query('SELECT * FROM users WHERE google_id = $1', [googleId]);
    if (rows[0]) return rows[0];

    // 2. Find by email - link existing account
    ({ rows } = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]));
    if (rows[0]) {
      const existing = rows[0];
      if (existing.password_hash && !existing.email_verified_at) {
        // Wachtwoordaccount dat dit adres nooit heeft bevestigd: mogelijk door
        // iemand anders aangemaakt. Google heeft nu bewezen wie de eigenaar is,
        // dus het oude wachtwoord en alle lopende sessies vervallen.
        await pool.query(
          `UPDATE users SET google_id = $1, password_hash = NULL,
                            token_version = COALESCE(token_version, 0) + 1
           WHERE id = $2`,
          [googleId, existing.id]
        );
        const { rows: fresh } = await pool.query('SELECT * FROM users WHERE id = $1', [existing.id]);
        return fresh[0];
      }
      await pool.query('UPDATE users SET google_id = $1 WHERE id = $2', [googleId, existing.id]);
      return existing;
    }

    // 3. Create new user (no password)
    ({ rows } = await pool.query(
      'INSERT INTO users (name, email, google_id) VALUES ($1, $2, $3) RETURNING *',
      [name, email, googleId]
    ));
    return rows[0];
  },

  setVerifyCode: async (userId, code, expiresAt) => {
    await pool.query('UPDATE users SET verify_code = $2, verify_code_expires = $3 WHERE id = $1', [userId, code, expiresAt]);
  },

  verifyEmailCode: async (userId, code) => {
    const { rows } = await pool.query(
      `UPDATE users
       SET email_verified_at = NOW(), verify_code = NULL, verify_code_expires = NULL
       WHERE id = $1 AND verify_code = $2 AND verify_code_expires > NOW()
       RETURNING id`,
      [userId, code]
    );
    return !!rows[0];
  },

  markEmailVerified: async (userId) => {
    await pool.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = $1', [userId]);
  },

  // Bezoeken per klant: bevestigde boekingen waarvan de sessie al begonnen of
  // voorbij is (NL-tijd), zelfde definitie als "x× eerder geweest" in het
  // rooster. Eén boeking = één bezoek, ongeacht de groepsgrootte.
  getCustomerVisitCounts: async () => {
    const { rows } = await pool.query(`
      SELECT u.id, u.name, u.email, u.marketing_opt_in_at,
             COUNT(b.id)::int AS visits
      FROM users u
      LEFT JOIN bookings b ON b.user_id = u.id AND b.status = 'confirmed'
        AND EXISTS (
          SELECT 1 FROM time_slots ts JOIN session_types st ON st.id = ts.session_type_id
          WHERE ts.id = b.time_slot_id AND st.is_custom IS NOT TRUE
            AND (ts.date || ' ' || ts.start_time) <= to_char(NOW() AT TIME ZONE 'Europe/Amsterdam', 'YYYY-MM-DD HH24:MI')
        )
      GROUP BY u.id
      ORDER BY visits DESC, u.name
    `);
    return rows;
  },

  getAllUsers: async () => {
    const { rows } = await pool.query(`
      SELECT u.id, u.name, u.email, u.created_at, u.admin_notes, u.admin_notes_private, u.waiver_signed_at, u.discount_pct, u.is_volunteer,
             COUNT(b.id)::int AS booking_count
      FROM users u
      LEFT JOIN bookings b ON b.user_id = u.id AND b.status != 'cancelled'
      GROUP BY u.id
      ORDER BY u.created_at DESC
    `);
    return rows;
  },

  updateUserAdminNotes: async (userId, notes) => {
    await pool.query('UPDATE users SET admin_notes = $1 WHERE id = $2', [notes, userId]);
  },

  updateUserPrivateNotes: async (userId, notes) => {
    await pool.query('UPDATE users SET admin_notes_private = $1 WHERE id = $2', [notes, userId]);
  },

  setUserVolunteer: async (userId, on) => {
    await pool.query('UPDATE users SET is_volunteer = $1 WHERE id = $2', [!!on, userId]);
  },

  setUserDiscount: async (userId, pct) => {
    await pool.query('UPDATE users SET discount_pct = $1 WHERE id = $2', [pct, userId]);
  },

  // Combi-deal Kantine: aantal diners per sessie (voor de deelbare kokspagina)
  getKantineCombiStats: async () => {
    const { rows } = await pool.query(`
      SELECT ts.date, ts.start_time, ts.end_time, st.name AS session_name,
             SUM(COALESCE(b.party_size, b.group_size))::int AS diners, COUNT(*)::int AS bookings,
             COUNT(*) FILTER (WHERE u.discount_pct > 0)::int AS huurders
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.kantine_addon_cents > 0 AND b.status = 'confirmed' AND NOT b.kantine_refunded
      GROUP BY ts.date, ts.start_time, ts.end_time, st.name
      ORDER BY ts.date DESC, ts.start_time DESC
    `);
    return rows;
  },

  getScheduleByDate: async (date) => {
    const { rows } = await pool.query(`
      SELECT
        ts.id         AS slot_id,
        ts.start_time,
        ts.end_time,
        ts.edition,
        ts.booking_closed,
        st.name       AS session_name,
        st.color,
        al.variant    AS aufguss_variant,
        COALESCE(ts.max_capacity, st.max_capacity) AS capacity,
        b.id          AS booking_id,
        b.group_size,
        b.is_buyout,
        b.party_size,
        b.status,
        b.checked_in,
        b.is_community_rate,
        -- Waarmee geboekt: membership, strippenkaart of gratis credits (€0-kaart)
        CASE
          WHEN b.subscription_id IS NOT NULL THEN 'membership'
          WHEN b.punch_pass_id IS NOT NULL THEN CASE WHEN pp.price_cents = 0 THEN 'free_credits' ELSE 'punch' END
          WHEN b.credits_used > 0 THEN 'membership'
          WHEN u.is_volunteer AND b.total_cents = 0 AND b.stripe_payment_intent_id IS NULL THEN 'volunteer'
        END           AS pay_source,
        u.is_volunteer,
        -- Lopend membership van de gast (ook als deze boeking los betaald is)
        (SELECT p.name FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
          WHERE s.user_id = u.id AND s.status IN ('active', 'past_due')
          ORDER BY s.created_at DESC LIMIT 1) AS member_plan,
        u.id          AS user_id,
        u.name        AS customer_name,
        u.email       AS customer_email,
        u.admin_notes,
        u.admin_notes_private,
        (SELECT COUNT(*)::int FROM bookings pb
          JOIN time_slots pts ON pts.id = pb.time_slot_id
          JOIN session_types pst ON pst.id = pts.session_type_id AND pst.is_custom IS NOT TRUE
          WHERE pb.user_id = u.id AND pb.status = 'confirmed'
            AND pb.id <> b.id
            AND (pts.date < ts.date OR (pts.date = ts.date AND pts.start_time < ts.start_time))
        ) AS past_visits
      FROM time_slots ts
      JOIN session_types st ON st.id = ts.session_type_id
      LEFT JOIN aufguss_log al ON al.time_slot_id = ts.id
      LEFT JOIN bookings b  ON b.time_slot_id = ts.id AND b.status = 'confirmed'
      LEFT JOIN users u     ON u.id = b.user_id
      LEFT JOIN punch_passes pp ON pp.id = b.punch_pass_id
      WHERE ts.date = $1 AND ts.is_cancelled = FALSE
      ORDER BY ts.start_time, b.id
    `, [date]);
    return rows;
  },

  // Opgieting (variant) van een Aufguss-slot vastleggen; leeg = verwijderen
  setAufgussVariant: async (slotId, variant, updatedBy) => {
    if (!variant || !variant.trim()) {
      await pool.query('DELETE FROM aufguss_log WHERE time_slot_id = $1', [slotId]);
      return null;
    }
    const { rows } = await pool.query(`
      INSERT INTO aufguss_log (time_slot_id, variant, updated_by, updated_at)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (time_slot_id) DO UPDATE SET variant = $2, updated_by = $3, updated_at = NOW()
      RETURNING time_slot_id, variant
    `, [slotId, variant.trim(), updatedBy || null]);
    return rows[0];
  },

  // Laatste (max 3) Aufguss-varianten die deze gebruikers vóór de gegeven
  // datum hebben meegemaakt - voor de roosterweergave bij een aankomende
  // Aufguss, zodat gasten niet twee keer dezelfde opgieting krijgen.
  getAufgussHistoryForUsers: async (userIds, beforeDate) => {
    if (!userIds.length) return [];
    const { rows } = await pool.query(`
      SELECT user_id, date, variant FROM (
        SELECT b.user_id, ts.date, al.variant,
               ROW_NUMBER() OVER (PARTITION BY b.user_id ORDER BY ts.date DESC, ts.start_time DESC) AS rn
        FROM bookings b
        JOIN time_slots ts ON ts.id = b.time_slot_id
        JOIN session_types st ON st.id = ts.session_type_id
        JOIN aufguss_log al ON al.time_slot_id = ts.id
        WHERE b.user_id = ANY($1)
          AND b.status = 'confirmed'
          AND st.name ILIKE '%aufguss%'
          AND ts.date < $2
      ) x
      WHERE rn <= 3
      ORDER BY user_id, date DESC
    `, [userIds, beforeDate]);
    return rows;
  },

  checkInBooking: async (bookingId, value) => {
    await pool.query('UPDATE bookings SET checked_in = $1 WHERE id = $2', [value, bookingId]);
  },

  // Dagnotitie op het rooster
  getScheduleNote: async (date) => {
    const { rows } = await pool.query('SELECT date, note, updated_by, updated_at FROM schedule_notes WHERE date = $1', [date]);
    return rows[0] || null;
  },

  setScheduleNote: async (date, note, updatedBy) => {
    if (!note || !note.trim()) {
      await pool.query('DELETE FROM schedule_notes WHERE date = $1', [date]);
      return null;
    }
    const { rows } = await pool.query(`
      INSERT INTO schedule_notes (date, note, updated_by, updated_at)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (date) DO UPDATE SET note = $2, updated_by = $3, updated_at = NOW()
      RETURNING date, note, updated_by, updated_at
    `, [date, note.trim(), updatedBy || null]);
    return rows[0];
  },

  // Losse terugbetaling (admin) vastleggen; removeKantine haalt het diner eraf
  // Atomair vastleggen vóór de Stripe-call: een dubbelklik of tweede tabblad
  // kan zo niet twee keer terugbetalen (totaal nooit boven maxCents, het diner
  // maar één keer). Geeft null als de claim niet (meer) past.
  claimManualRefund: async (bookingId, cents, removeKantine, maxCents) => {
    const { rows } = await pool.query(
      `UPDATE bookings SET refunded_cents = refunded_cents + $2,
              kantine_refunded = kantine_refunded OR ($3 AND kantine_addon_cents > 0)
        WHERE id = $1 AND status = 'confirmed'
          AND refunded_cents + $2 <= $4
          AND NOT ($3 AND kantine_refunded)
        RETURNING refunded_cents, kantine_refunded`,
      [bookingId, cents, !!removeKantine, maxCents]);
    return rows[0] || null;
  },

  // Refund uit het Stripe-dashboard op een boeking die blijft staan: het
  // totaal dat Stripe meldt overnemen (idempotent, nooit omlaag)
  syncStripeRefund: async (bookingId, amountRefunded) => {
    await pool.query('UPDATE bookings SET refunded_cents = GREATEST(refunded_cents, $2) WHERE id = $1',
      [bookingId, Number(amountRefunded) || 0]);
  },

  // Terugdraaien als Stripe de refund weigert
  releaseManualRefund: async (bookingId, cents, kantineClaimed) => {
    await pool.query(
      `UPDATE bookings SET refunded_cents = GREATEST(0, refunded_cents - $2),
              kantine_refunded = CASE WHEN $3 THEN FALSE ELSE kantine_refunded END
        WHERE id = $1`,
      [bookingId, cents, !!kantineClaimed]);
  },

  // Atomair: alleen de eerste verzilvering slaagt (voorkomt dubbel gebruik bij Kantine)
  redeemKantineBooking: async (bookingId) => {
    const { rows } = await pool.query(`
      UPDATE bookings SET kantine_redeemed_at = NOW()
      WHERE id = $1 AND kantine_addon_cents > 0 AND kantine_redeemed_at IS NULL
      RETURNING kantine_redeemed_at
    `, [bookingId]);
    return rows[0] || null;
  },

  getUserBookings: async (userId) => {
    const { rows } = await pool.query(`
      SELECT b.id, b.group_size, b.status, b.cancel_reason, b.total_cents, b.credits_used, b.created_at,
             b.punch_pass_id, b.paid_cents,
             pp.price_cents AS punch_pass_price_cents,
             ts.date, ts.start_time, ts.end_time, ts.edition,
             st.name AS session_name
      FROM bookings b
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      LEFT JOIN punch_passes pp ON pp.id = b.punch_pass_id
      WHERE b.user_id = $1
      ORDER BY ts.date DESC, ts.start_time DESC
    `, [userId]);
    return rows;
  },

  // Bookings
  createBooking: async (userId, slotId, groupSize, totalCents, kantineAddonCents = 0, isCommunityRate = false) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Lock the slot row first (no GROUP BY allowed with FOR UPDATE)
      const { rows: slotRows } = await client.query(`
        SELECT ts.id, COALESCE(ts.max_capacity, st.max_capacity) AS capacity
        FROM time_slots ts
        JOIN session_types st ON st.id = ts.session_type_id
        WHERE ts.id = $1 AND ts.is_cancelled = FALSE
        FOR UPDATE OF ts
      `, [slotId]);
      if (!slotRows[0]) throw Object.assign(new Error('Slot not found'), { code: 'SLOT_NOT_FOUND' });
      const { capacity } = slotRows[0];
      // Count existing bookings separately
      const { rows: countRows } = await client.query(
        `SELECT COALESCE(SUM(group_size), 0)::int AS booked FROM bookings WHERE time_slot_id = $1 AND status != 'cancelled' AND (hold_until IS NULL OR hold_until > NOW())`,
        [slotId]
      );
      const booked = countRows[0].booked;
      if (booked + groupSize > capacity) throw Object.assign(new Error(`Only ${capacity - booked} spot(s) remaining`), { code: 'NO_CAPACITY', spots_left: capacity - booked });
      if (isCommunityRate) {
        // Cap onder de slotlock hertellen: twee parallelle requests kunnen niet
        // allebei de laatste Community Rate-plek claimen. Eigen oude pendings
        // tellen niet mee - die worden direct hierna gesuperseded.
        const { MAX_PER_SLOT } = require('../utils/community-rate');
        const { rows: commRows } = await client.query(
          `SELECT COUNT(*)::int AS n FROM bookings
           WHERE time_slot_id = $1 AND is_community_rate = TRUE AND status != 'cancelled'
             AND (hold_until IS NULL OR hold_until > NOW())
             AND NOT (user_id = $2 AND status = 'pending'
                      AND COALESCE(stripe_payment_status, '') NOT IN ('succeeded', 'processing'))`,
          [slotId, userId]
        );
        if (commRows[0].n >= MAX_PER_SLOT)
          throw Object.assign(new Error('De Community Rate-plekken voor deze sessie zijn al vergeven.'), { code: 'NO_COMMUNITY' });
      }
      const { rows } = await client.query(
        'INSERT INTO bookings (user_id, time_slot_id, group_size, total_cents, kantine_addon_cents, is_community_rate) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
        [userId, slotId, groupSize, totalCents, kantineAddonCents, !!isCommunityRate]
      );
      await client.query('COMMIT');
      return rows[0];
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  getBookingsByUser: async (userId) => {
    const { rows } = await pool.query(`
      SELECT b.*,
             ts.date, ts.start_time, ts.end_time,
             st.name AS session_name, st.duration_min, st.id AS session_type_id
      FROM bookings b
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.user_id = $1
        AND COALESCE(b.cancel_reason, '') <> 'unpaid'
      ORDER BY ts.date DESC, ts.start_time DESC
    `, [userId]);
    return rows;
  },

  getBookingById: async (id) => {
    const { rows } = await pool.query(`
      SELECT b.*,
             u.name AS customer_name, u.email AS customer_email,
             ts.date, ts.start_time, ts.end_time, ts.artist, ts.edition, ts.is_private,
             st.name AS session_name, st.duration_min,
             st.is_custom, st.description AS type_description, st.description_nl AS type_description_nl
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.id = $1
    `, [id]);
    return rows[0] || null;
  },

  getBookingByPaymentIntent: async (paymentIntentId) => {
    const { rows } = await pool.query(`
      SELECT b.*,
             u.name AS customer_name, u.email AS customer_email,
             ts.date, ts.start_time, ts.end_time,
             st.name AS session_name,
             st.is_custom, st.description AS type_description, st.description_nl AS type_description_nl
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.stripe_payment_intent_id = $1
    `, [paymentIntentId]);
    return rows[0] || null;
  },

  setBookingPendingPromo: async (bookingId, giftCardId, milestoneId, discountCents, discountCodeId) => {
    await pool.query(
      `UPDATE bookings
       SET pending_gift_card_id = $2, pending_milestone_id = $3, pending_discount_cents = $4,
           pending_discount_code_id = $5
       WHERE id = $1`,
      [bookingId, giftCardId, milestoneId, discountCents, discountCodeId || null]
    );
  },

  // Reserveer cadeaubonsaldo op een boeking, atomair onder een rijlock op de bon.
  // Voorkomt dat twee parallelle boekingen allebei hetzelfde saldo reserveren.
  reserveGiftCardOnBooking: async (bookingId, giftCardId, discountCents) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: cardRows } = await client.query(
        'SELECT remaining_amount_cents, status FROM gift_cards WHERE id = $1 FOR UPDATE',
        [giftCardId]
      );
      const card = cardRows[0];
      let ok = false;
      if (card && card.status !== 'pending' && card.status !== 'expired') {
        const { rows: resRows } = await client.query(
          `SELECT COALESCE(SUM(pending_discount_cents), 0)::int AS reserved
           FROM bookings
           WHERE pending_gift_card_id = $1 AND status = 'pending'
             AND (hold_until IS NULL OR hold_until > NOW()) AND id != $2`,
          [giftCardId, bookingId]
        );
        if (card.remaining_amount_cents - resRows[0].reserved >= discountCents) {
          await client.query(
            'UPDATE bookings SET pending_gift_card_id = $2, pending_discount_cents = $3 WHERE id = $1',
            [bookingId, giftCardId, discountCents]
          );
          ok = true;
        }
      }
      await client.query('COMMIT');
      return ok;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  },

  // ── Kortingscodes (admin-beheerd) ──
  getDiscountCodeByCode: async (code) => {
    const { rows } = await pool.query('SELECT * FROM discount_codes WHERE UPPER(code) = UPPER($1)', [String(code).trim()]);
    return rows[0] || null;
  },

  getAllDiscountCodes: async () => {
    const { rows } = await pool.query('SELECT * FROM discount_codes ORDER BY created_at DESC');
    return rows;
  },

  createDiscountCode: async ({ code, discount_pct, discount_cents, applies_to, valid_until, max_uses, once_per_customer }) => {
    const { rows } = await pool.query(
      `INSERT INTO discount_codes (code, discount_pct, discount_cents, applies_to, valid_until, max_uses, once_per_customer)
       VALUES (UPPER($1), $2, $3, $4, $5, $6, $7) RETURNING *`,
      [code.trim(), discount_pct || null, discount_cents || null, applies_to, valid_until || null, max_uses || null, !!once_per_customer]
    );
    return rows[0];
  },

  setDiscountCodeActive: async (id, isActive) => {
    const { rows } = await pool.query(
      'UPDATE discount_codes SET is_active = $2 WHERE id = $1 RETURNING *',
      [id, !!isActive]
    );
    return rows[0] || null;
  },

  hasUserUsedDiscountCode: async (codeId, userId) => {
    const { rows } = await pool.query(
      'SELECT 1 FROM discount_code_uses WHERE code_id = $1 AND user_id = $2 LIMIT 1',
      [codeId, userId]
    );
    return !!rows[0];
  },

  // Lopende (pending) boekingen die deze code al vasthouden - tellen mee voor
  // max_uses / once_per_customer, anders kun je met parallelle boekingen een
  // eenmalige code meerdere keren laten valideren vóór hij wordt afgeboekt.
  // Eigen pendings tellen niet mee: die worden bij een nieuwe boeking
  // vervangen (supersedePendingBookings), net als bij de bon-/mijlpaalcheck.
  countPendingDiscountHolds: async (codeId, userId) => {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM bookings
       WHERE pending_discount_code_id = $1 AND status = 'pending' AND user_id != $2
         AND (hold_until IS NULL OR hold_until > NOW())`,
      [codeId, userId]
    );
    return rows[0];
  },

  // Gebruik registreren ná geslaagde betaling. De teller is een guard tegen max_uses,
  // maar een al betaalde korting wordt nooit teruggedraaid - alleen luid gelogd.
  // `db` kan een transactie-client zijn (redeemPendingPromo) of de pool.
  redeemDiscountCode: async (codeId, userId, { bookingId = null, punchPassId = null } = {}, db = pool) => {
    const { rows } = await db.query(
      `UPDATE discount_codes SET use_count = use_count + 1
       WHERE id = $1 AND (max_uses IS NULL OR use_count < max_uses) RETURNING id`,
      [codeId]
    );
    if (!rows[0]) console.error(`Kortingscode ${codeId}: max_uses overschreden bij inwisselen (boeking ${bookingId}, pass ${punchPassId})`);
    await db.query(
      'INSERT INTO discount_code_uses (code_id, user_id, booking_id, punch_pass_id) VALUES ($1, $2, $3, $4)',
      [codeId, userId, bookingId, punchPassId]
    );
  },

  // Redeem a gift card / milestone code attached to a booking, exactly once.
  // The atomic clear-and-return makes concurrent calls (webhook + /confirm) safe:
  // only the first caller gets the pending values back. Alles in één transactie:
  // een crash halverwege mag nooit de pending-velden wissen zonder dat de bon
  // gedebiteerd en applied_gift_card_id (nodig voor refunds) gezet is.
  redeemPendingPromo: async (bookingId) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE bookings b
         SET pending_gift_card_id = NULL, pending_milestone_id = NULL, pending_discount_cents = NULL,
             pending_discount_code_id = NULL
         FROM (SELECT id, user_id, pending_gift_card_id, pending_milestone_id, pending_discount_cents,
                      pending_discount_code_id
               FROM bookings WHERE id = $1 FOR UPDATE) old
         WHERE b.id = old.id
           AND (old.pending_gift_card_id IS NOT NULL OR old.pending_milestone_id IS NOT NULL
                OR old.pending_discount_code_id IS NOT NULL)
         RETURNING old.user_id,
                   old.pending_gift_card_id AS gift_card_id,
                   old.pending_milestone_id AS milestone_id,
                   old.pending_discount_cents AS discount_cents,
                   old.pending_discount_code_id AS discount_code_id`,
        [bookingId]
      );
      const p = rows[0];
      if (!p) {
        await client.query('COMMIT');
        return null;
      }
      if (p.milestone_id) {
        const { rows: ms } = await client.query(
          'UPDATE user_milestones SET redeemed_at = NOW() WHERE id = $1 AND redeemed_at IS NULL RETURNING id',
          [p.milestone_id]
        );
        if (!ms[0]) console.error(`Milestone ${p.milestone_id}: al ingewisseld bij bevestigen van boeking ${bookingId}`);
        // Alleen vastleggen als déze boeking de code echt heeft ingewisseld,
        // anders zou een annulering hier de code van een andere boeking vrijgeven
        else await client.query('UPDATE bookings SET applied_milestone_id = $2 WHERE id = $1', [bookingId, p.milestone_id]);
      }
      if (p.discount_code_id) {
        await queries.redeemDiscountCode(p.discount_code_id, p.user_id, { bookingId }, client);
      }
      if (p.gift_card_id) {
        const { rows: debited } = await client.query(
          `UPDATE gift_cards
           SET remaining_amount_cents = remaining_amount_cents - $2,
               status = CASE WHEN remaining_amount_cents - $2 <= 0 THEN 'depleted' ELSE status END
           WHERE id = $1 AND remaining_amount_cents >= $2
           RETURNING id`,
          [p.gift_card_id, p.discount_cents || 0]
        );
        if (!debited[0]) {
          // Saldo intussen elders gebruikt: rest afboeken en luid loggen - de
          // reserveringscheck bij het aanmaken hoort dit normaal te voorkomen.
          console.error(`Gift card ${p.gift_card_id}: onvoldoende saldo bij inwisselen voor boeking ${bookingId}; rest afgeboekt`);
          await client.query(
            `UPDATE gift_cards SET remaining_amount_cents = 0, status = 'depleted' WHERE id = $1`,
            [p.gift_card_id]
          );
        }
        await client.query(
          'UPDATE bookings SET applied_gift_card_id = $2, applied_gift_discount_cents = $3 WHERE id = $1',
          [bookingId, p.gift_card_id, p.discount_cents || 0]
        );
      }
      await client.query('COMMIT');
      return p;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  // Gereserveerde bon/code loslaten zonder in te wisselen (boeking wordt
  // volledig met credits betaald, dus de korting is nergens voor nodig)
  clearPendingPromo: async (bookingId) => {
    await pool.query(
      `UPDATE bookings
       SET pending_gift_card_id = NULL, pending_milestone_id = NULL,
           pending_discount_cents = NULL, pending_discount_code_id = NULL
       WHERE id = $1`,
      [bookingId]
    );
  },

  // Stort de ingewisselde cadeaubon-portie van een boeking terug (pct = deel in %).
  // Atomic clear-and-return: dubbel aanroepen stort nooit dubbel terug.
  restoreGiftCardForBooking: async (bookingId, pct = 100) => {
    const { rows } = await pool.query(
      `UPDATE bookings b
       SET applied_gift_card_id = NULL, applied_gift_discount_cents = NULL
       FROM (SELECT id, applied_gift_card_id AS gid, applied_gift_discount_cents AS amt
             FROM bookings WHERE id = $1 FOR UPDATE) old
       WHERE b.id = old.id AND old.gid IS NOT NULL AND COALESCE(old.amt, 0) > 0
       RETURNING old.gid, old.amt`,
      [bookingId]
    );
    const r = rows[0];
    if (!r) return null;
    const restoreCents = Math.floor(r.amt * pct / 100);
    if (restoreCents <= 0) return null;
    await pool.query(
      `UPDATE gift_cards
       SET remaining_amount_cents = remaining_amount_cents + $2,
           status = CASE WHEN status = 'depleted' THEN 'active' ELSE status END
       WHERE id = $1`,
      [r.gid, restoreCents]
    );
    return { gift_card_id: r.gid, restored_cents: restoreCents };
  },

  // Geeft de korting-/mijlpaalcode van een boeking weer vrij (bij volledige
  // annulering). Atomic clear-and-return, dus dubbel aanroepen geeft niets
  // dubbel vrij. Retourneert { discount_code_id, milestone_id } of null.
  releasePromoForBooking: async (bookingId) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: uses } = await client.query(
        'DELETE FROM discount_code_uses WHERE booking_id = $1 RETURNING code_id',
        [bookingId]
      );
      for (const u of uses) {
        await client.query(
          'UPDATE discount_codes SET use_count = GREATEST(use_count - 1, 0) WHERE id = $1',
          [u.code_id]
        );
      }
      const { rows: ms } = await client.query(
        `UPDATE bookings b SET applied_milestone_id = NULL
         FROM (SELECT id, applied_milestone_id AS mid FROM bookings WHERE id = $1 FOR UPDATE) old
         WHERE b.id = old.id AND old.mid IS NOT NULL
         RETURNING old.mid`,
        [bookingId]
      );
      if (ms[0]) {
        await client.query('UPDATE user_milestones SET redeemed_at = NULL WHERE id = $1', [ms[0].mid]);
      }
      await client.query('COMMIT');
      if (!uses.length && !ms[0]) return null;
      return { discount_code_id: uses[0] ? uses[0].code_id : null, milestone_id: ms[0] ? ms[0].mid : null };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  updateBookingPayment: async (bookingId, paymentIntentId, status) => {
    // Alleen pending → confirmed: een geannuleerde boeking mag door een late
    // betaling nooit heractiveerd worden (de plek kan al opnieuw verkocht zijn).
    // De bevestigingsmail wordt door de aanroeper gestuurd + gemarkeerd.
    await pool.query(`
      UPDATE bookings
      SET stripe_payment_intent_id = $1,
          stripe_payment_status    = $2,
          status                   = CASE WHEN $2 = 'succeeded' AND status = 'pending' THEN 'confirmed' ELSE status END
      WHERE id = $3
    `, [paymentIntentId, status, bookingId]);
  },

  // Hybride combi-boeking: eigen plek met credits, de rest al via Stripe betaald.
  // Idempotent: alleen een pending boeking wordt bevestigd.
  // unlimitedSubId: het Unlimited-membership waarmee geboekt wordt (0 credits),
  // zodat ook die boeking aan het membership gekoppeld wordt.
  confirmBookingWithCredits: async (bookingId, userId, creditsToUse, paymentIntentId, paidCents, unlimitedSubId = null) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const bk = await client.query('SELECT status FROM bookings WHERE id = $1 FOR UPDATE', [bookingId]);
      if (!bk.rows[0] || bk.rows[0].status !== 'pending') {
        await client.query('ROLLBACK');
        return { ok: bk.rows[0] ? bk.rows[0].status === 'confirmed' : false, already: true };
      }
      let punchPassId = null;
      let subscriptionId = creditsToUse > 0 ? null : unlimitedSubId;
      if (creditsToUse > 0) {
        // Eerst het abonnement proberen (alleen 'active': bij een mislukte
        // incasso geen credits meer), anders één strippenkaart (vroegst-
        // verlopend) met genoeg saldo
        const { rows } = await client.query(
          "UPDATE subscriptions SET credits_remaining = credits_remaining - $1 WHERE user_id = $2 AND status = 'active' AND credits_remaining >= $1 RETURNING id",
          [creditsToUse, userId]
        );
        if (rows[0]) subscriptionId = rows[0].id;
        if (!rows[0]) {
          const pp = await client.query(`
            UPDATE punch_passes SET credits_remaining = credits_remaining - $1
            WHERE id = (
              SELECT id FROM punch_passes
              WHERE user_id = $2 AND credits_remaining >= $1 AND expires_at > NOW()
              ORDER BY expires_at LIMIT 1
            ) RETURNING id
          `, [creditsToUse, userId]);
          if (!pp.rows[0]) {
            await client.query('ROLLBACK');
            return { ok: false, insufficient: true };
          }
          punchPassId = pp.rows[0].id;
        }
      }
      await client.query(
        `UPDATE bookings SET status = 'confirmed', credits_used = $2, punch_pass_id = $3, stripe_payment_status = 'succeeded',
                             stripe_payment_intent_id = COALESCE($4, stripe_payment_intent_id), paid_cents = $5,
                             subscription_id = $6, credits_deducted_at = NOW()
         WHERE id = $1`,
        [bookingId, creditsToUse, punchPassId, paymentIntentId, paidCents ?? null, subscriptionId]
      );
      await client.query('COMMIT');
      return { ok: true };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  // Admin
  getAdminByEmail: async (email) => {
    const { rows } = await pool.query('SELECT * FROM admin_users WHERE LOWER(email) = LOWER(TRIM($1))', [email]);
    return rows[0] || null;
  },

  getAllBookings: async (filters = {}) => {
    let sql = `
      SELECT b.*,
             u.name AS customer_name, u.email AS customer_email,
             ts.date, ts.start_time, ts.end_time,
             st.name AS session_name,
             COALESCE(dc.code, pdc.code) AS discount_code,
             pp.price_cents AS punch_pass_price_cents
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      LEFT JOIN discount_code_uses dcu ON dcu.booking_id = b.id
      LEFT JOIN discount_codes dc  ON dc.id  = dcu.code_id
      LEFT JOIN discount_codes pdc ON pdc.id = b.pending_discount_code_id
      LEFT JOIN punch_passes pp ON pp.id = b.punch_pass_id
      WHERE 1=1
    `;
    const params = [];
    let p = 1;
    if (filters.from)            { sql += ` AND ts.date >= $${p++}`;  params.push(filters.from); }
    if (filters.to)              { sql += ` AND ts.date <= $${p++}`;  params.push(filters.to); }
    if (filters.session_type_id) { sql += ` AND st.id = $${p++}`;    params.push(filters.session_type_id); }
    if (filters.status === 'unpaid')         sql += " AND b.status = 'cancelled' AND b.cancel_reason = 'unpaid'";
    else if (filters.status === 'cancelled') sql += " AND b.status = 'cancelled' AND COALESCE(b.cancel_reason, '') <> 'unpaid'";
    else if (filters.status)     { sql += ` AND b.status = $${p++}`; params.push(filters.status); }
    if (filters.recent) {
      sql += ` ORDER BY b.created_at DESC LIMIT $${p++}`;
      params.push(Math.min(parseInt(filters.recent, 10) || 10, 100));
    } else {
      sql += ' ORDER BY ts.date ASC, ts.start_time ASC';
    }
    const { rows } = await pool.query(sql, params);
    return rows;
  },

  getAllSlots: async (filters = {}) => {
    let sql = `
      SELECT ts.*,
             ts.price_cents AS slot_price_cents,
             st.name AS session_name, COALESCE(ts.price_cents, st.price_cents) AS price_cents, st.max_capacity AS type_capacity,
             COALESCE(SUM(CASE WHEN b.status != 'cancelled' AND (b.hold_until IS NULL OR b.hold_until > NOW()) THEN b.group_size ELSE 0 END), 0)::int AS booked,
             (SELECT COUNT(*)::int FROM waitlist w WHERE w.time_slot_id = ts.id) AS waitlist_count
      FROM time_slots ts
      JOIN session_types st ON st.id = ts.session_type_id
      LEFT JOIN bookings b ON b.time_slot_id = ts.id
      WHERE 1=1
    `;
    const params = [];
    let p = 1;
    if (filters.from) { sql += ` AND ts.date >= $${p++}`; params.push(filters.from); }
    if (filters.to)   { sql += ` AND ts.date <= $${p++}`; params.push(filters.to); }
    sql += ' GROUP BY ts.id, st.name, st.price_cents, st.max_capacity ORDER BY ts.date DESC, ts.start_time DESC';
    const { rows } = await pool.query(sql, params);
    return rows;
  },

  // excludeId: bij het bijwerken van een bestaand slot telt het slot zelf niet
  // als overlap.
  findOverlappingSlot: async (date, startTime, endTime, excludeId = null) => {
    const { rows } = await pool.query(`
      SELECT ts.id, ts.start_time, ts.end_time, st.name AS session_name
      FROM time_slots ts
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE ts.date = $1 AND ts.is_cancelled = FALSE
        AND st.is_custom IS NOT TRUE -- custom (bijv. massage) loopt naast de sauna
        AND ts.start_time < $3 AND ts.end_time > $2
        AND ($4::int IS NULL OR ts.id != $4)
      ORDER BY ts.start_time
      LIMIT 1
    `, [date, startTime, endTime, excludeId]);
    return rows[0] || null;
  },

  createSlot: async (sessionTypeId, date, startTime, endTime, maxCapacity, notes, priceCents, isPrivate, artist, edition = null) => {
    const price = (priceCents === null || priceCents === undefined) ? null : parseInt(priceCents);
    const { rows } = await pool.query(`
      INSERT INTO time_slots (session_type_id, date, start_time, end_time, max_capacity, notes, price_cents, is_private, artist, edition)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id
    `, [sessionTypeId, date, startTime, endTime, maxCapacity || null, notes || null, price, !!isPrivate, artist || null, edition || null]);
    return rows[0]; // { id }
  },

  updateSlot: async (id, data) => {
    const price = (data.price_cents === null || data.price_cents === undefined) ? null : parseInt(data.price_cents);
    await pool.query(`
      UPDATE time_slots SET date = $1, start_time = $2, end_time = $3, max_capacity = $4, notes = $5, price_cents = $6, is_private = $7, artist = $8,
        session_type_id = COALESCE($10, session_type_id), edition = $11
      WHERE id = $9
    `, [data.date, data.start_time, data.end_time, data.max_capacity || null, data.notes || null, price, !!data.is_private, data.artist || null, id, data.session_type_id || null, data.edition || null]);
  },

  setSlotBookingClosed: async (id, closed) => {
    const { rows } = await pool.query('UPDATE time_slots SET booking_closed = $2 WHERE id = $1 RETURNING id, booking_closed', [id, !!closed]);
    return rows[0] || null;
  },

  cancelSlot: async (id) => {
    await pool.query('UPDATE time_slots SET is_cancelled = TRUE WHERE id = $1', [id]);
  },

  cancelBooking: async (id) => {
    await pool.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [id]);
  },

  // Niet afgeronde boeking laten vervallen (alleen zolang hij nog pending is)
  abandonBooking: async (id) => {
    const { rowCount } = await pool.query(
      "UPDATE bookings SET status = 'cancelled', cancel_reason = 'unpaid' WHERE id = $1 AND status = 'pending'", [id]);
    return rowCount;
  },

  // Annulering atomair claimen: alleen de eerste aanroep krijgt de rij terug
  // (met de actuele betaalstatus, niet een eerder gelezen momentopname), zodat
  // klant, admin en webhook nooit allebei refunden.
  // refundPct: welk deel van een (eventueel pas later binnenkomende) betaling
  // bij deze annulering wordt terugbetaald.
  // Admin verzet een bevestigde boeking naar een ander slot. Slot-rij wordt
  // gelockt (zelfde volgorde als createBooking) zodat een gelijktijdige
  // boeking de laatste plek niet dubbel kan claimen. Met force mag het nieuwe
  // slot overboekt raken (bewuste keuze van de admin). Herinnering en check-in
  // worden gereset, want die horen bij de oude sessie.
  moveBookingToSlot: async (bookingId, newSlotId, { force = false } = {}) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: slotRows } = await client.query(`
        SELECT ts.id, COALESCE(ts.max_capacity, st.max_capacity) AS capacity
        FROM time_slots ts
        JOIN session_types st ON st.id = ts.session_type_id
        WHERE ts.id = $1 AND ts.is_cancelled = FALSE
        FOR UPDATE OF ts
      `, [newSlotId]);
      if (!slotRows[0]) throw Object.assign(new Error('Slot niet gevonden of geannuleerd.'), { code: 'SLOT_NOT_FOUND' });
      const { rows: bRows } = await client.query(
        'SELECT id, status, time_slot_id, group_size FROM bookings WHERE id = $1 FOR UPDATE', [bookingId]);
      const booking = bRows[0];
      if (!booking) throw Object.assign(new Error('Boeking niet gevonden.'), { code: 'BOOKING_NOT_FOUND' });
      if (booking.status !== 'confirmed') throw Object.assign(new Error('Alleen bevestigde boekingen kunnen worden verzet.'), { code: 'NOT_CONFIRMED' });
      if (booking.time_slot_id === newSlotId) throw Object.assign(new Error('De boeking staat al in dit slot.'), { code: 'SAME_SLOT' });
      const { rows: countRows } = await client.query(
        `SELECT COALESCE(SUM(group_size), 0)::int AS booked FROM bookings
         WHERE time_slot_id = $1 AND status != 'cancelled' AND (hold_until IS NULL OR hold_until > NOW())`,
        [newSlotId]
      );
      const spotsLeft = slotRows[0].capacity - countRows[0].booked;
      if (!force && booking.group_size > spotsLeft)
        throw Object.assign(new Error(`Nog maar ${Math.max(0, spotsLeft)} plek(ken) vrij in dit slot.`), { code: 'NO_CAPACITY', spots_left: Math.max(0, spotsLeft) });
      await client.query(
        'UPDATE bookings SET time_slot_id = $2, reminder_sent = FALSE, checked_in = FALSE WHERE id = $1',
        [bookingId, newSlotId]
      );
      await client.query('COMMIT');
      return { from_slot_id: booking.time_slot_id, overbooked: booking.group_size > spotsLeft };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  // Deelannulering atomair vastleggen vóór de Stripe-refund: group_size moet
  // nog kloppen (geen gelijktijdige tweede annulering), anders null.
  claimPartialCancel: async (id, expectedSize, c) => {
    const { rows } = await pool.query(
      `UPDATE bookings SET group_size = group_size - $3,
              partial_cancelled = partial_cancelled + $3,
              refunded_cents = refunded_cents + $4,
              partial_kept_cents = partial_kept_cents + $5,
              applied_gift_discount_cents = CASE WHEN applied_gift_discount_cents IS NULL THEN NULL
                                                 ELSE applied_gift_discount_cents - $6 END,
              partial_gift_removed_cents = partial_gift_removed_cents + $6
        WHERE id = $1 AND status = 'confirmed' AND group_size = $2 AND group_size > $3
        RETURNING *`,
      [id, expectedSize, c.persons, c.stripe_refund_cents, c.stripe_kept_cents, c.gift_removed_cents]);
    return rows[0] || null;
  },

  // Terugdraaien als de Stripe-refund mislukt
  releasePartialCancel: async (id, c) => {
    await pool.query(
      `UPDATE bookings SET group_size = group_size + $2,
              partial_cancelled = GREATEST(0, partial_cancelled - $2),
              refunded_cents = GREATEST(0, refunded_cents - $3),
              partial_kept_cents = GREATEST(0, partial_kept_cents - $4),
              applied_gift_discount_cents = CASE WHEN applied_gift_discount_cents IS NULL THEN NULL
                                                 ELSE applied_gift_discount_cents + $5 END,
              partial_gift_removed_cents = GREATEST(0, partial_gift_removed_cents - $5)
        WHERE id = $1`,
      [id, c.persons, c.stripe_refund_cents, c.stripe_kept_cents, c.gift_removed_cents]);
  },

  restoreGiftCardAmount: async (giftCardId, cents) => {
    if (!giftCardId || !(cents > 0)) return;
    await pool.query(
      `UPDATE gift_cards
       SET remaining_amount_cents = remaining_amount_cents + $2,
           status = CASE WHEN status = 'depleted' THEN 'active' ELSE status END
       WHERE id = $1`,
      [giftCardId, cents]);
  },

  claimBookingCancel: async (id, refundPct = 100) => {
    const { rows } = await pool.query(
      `UPDATE bookings b SET status = 'cancelled', cancel_refund_pct = $2
       FROM (SELECT id, status AS prev_status FROM bookings WHERE id = $1 FOR UPDATE) old
       WHERE b.id = old.id AND old.prev_status != 'cancelled'
       RETURNING b.*, old.prev_status`,
      [id, refundPct]
    );
    return rows[0] || null;
  },

  getPendingBookingsByUser: async (userId) => {
    const { rows } = await pool.query(
      `SELECT id, stripe_payment_intent_id FROM bookings
       WHERE user_id = $1 AND status = 'pending' AND COALESCE(is_walkin, FALSE) = FALSE`,
      [userId]
    );
    return rows;
  },

  getActiveBookingsForSlot: async (slotId) => {
    const { rows } = await pool.query(`
      SELECT b.*,
             u.name AS customer_name, u.email AS customer_email,
             ts.date, ts.start_time, ts.end_time,
             st.name AS session_name
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.time_slot_id = $1 AND b.status != 'cancelled'
        AND (b.status != 'pending' OR b.hold_until IS NULL OR b.hold_until > NOW())
    `, [slotId]);
    return rows;
  },

  getUnclaimedPaidWaitlistForSlot: async (slotId) => {
    const { rows } = await pool.query(`
      SELECT w.id, w.user_id, w.group_size, w.total_cents, w.stripe_payment_intent_id,
             u.name AS customer_name, u.email AS customer_email,
             ts.date, ts.start_time, ts.end_time,
             st.name AS session_name
      FROM waitlist w
      JOIN users u ON u.id = w.user_id
      JOIN time_slots ts ON ts.id = w.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE w.time_slot_id = $1
        AND w.stripe_payment_status = 'paid'
        AND w.claimed_booking_id IS NULL
    `, [slotId]);
    return rows;
  },

  markWaitlistRefunded: async (waitlistId) => {
    await pool.query("UPDATE waitlist SET stripe_payment_status = 'refunded' WHERE id = $1", [waitlistId]);
  },

  // Password reset
  createPasswordResetToken: async (userId, token, expiresAt) => {
    // Delete any existing tokens for this user first
    await pool.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [userId]);
    await pool.query(
      'INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [userId, token, expiresAt]
    );
  },

  getPasswordResetToken: async (token) => {
    const { rows } = await pool.query(
      'SELECT * FROM password_reset_tokens WHERE token = $1 AND expires_at > NOW()',
      [token]
    );
    return rows[0] || null;
  },

  deletePasswordResetToken: async (token) => {
    await pool.query('DELETE FROM password_reset_tokens WHERE token = $1', [token]);
  },

  updateUserPassword: async (userId, passwordHash) => {
    // Bump token_version so all existing sessions are logged out after a reset
    await pool.query(
      'UPDATE users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2',
      [passwordHash, userId]
    );
  },

  // Fire-and-forget security audit logging - must never break the request flow
  auditLog: ({ actor_type = null, actor_id = null, actor_email = null, action, target = null, detail = null, ip = null }) => {
    pool.query(
      `INSERT INTO audit_log (actor_type, actor_id, actor_email, action, target, detail, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [actor_type, actor_id, actor_email, action, target, detail, ip]
    ).catch(err => console.error('Audit log write failed:', err.message));
  },

  getAuditLog: async (limit = 200) => {
    const { rows } = await pool.query(
      'SELECT * FROM audit_log ORDER BY id DESC LIMIT $1',
      [Math.min(limit, 1000)]
    );
    return rows;
  },

  // Token-version lookups for revocable JWTs (one indexed PK query per request)
  getUserTokenVersion: async (id) => {
    const { rows } = await pool.query('SELECT token_version FROM users WHERE id = $1', [id]);
    return rows[0] ? rows[0].token_version : null;
  },

  getAdminTokenVersion: async (id) => {
    const { rows } = await pool.query('SELECT token_version FROM admin_users WHERE id = $1', [id]);
    return rows[0] ? rows[0].token_version : null;
  },

  // Reminder emails
  getBookingsNeedingReminder: async () => {
    const { rows } = await pool.query(`
      SELECT b.id, b.group_size, b.total_cents,
             u.name AS customer_name, u.email AS customer_email,
             ts.date, ts.start_time, ts.end_time, ts.artist, ts.edition,
             st.name AS session_name,
             st.is_custom, st.description AS type_description, st.description_nl AS type_description_nl
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.status = 'confirmed'
        AND b.reminder_sent = FALSE
        AND (ts.date::text || ' ' || ts.start_time)::timestamp
            BETWEEN (NOW() AT TIME ZONE 'Europe/Amsterdam') + INTERVAL '23 hours'
                AND (NOW() AT TIME ZONE 'Europe/Amsterdam') + INTERVAL '25 hours'
    `);
    return rows;
  },

  markReminderSent: async (bookingId) => {
    await pool.query('UPDATE bookings SET reminder_sent = TRUE WHERE id = $1', [bookingId]);
  },

  // Bedankmail na eerste bezoek: gebruikers van wie de eerste check-in gisteren was.
  // Bewust exact één dag: de mailtekst zegt "gisteren", dus geen inhaalslag voor
  // oudere bezoeken. ts.date is VARCHAR, dus de datum als tekst vergelijken
  // (YYYY-MM-DD sorteert correct) - een echte date ernaast laat de query crashen.
  getUsersNeedingFirstVisitThanks: async () => {
    const { rows } = await pool.query(`
      SELECT u.id, u.name AS customer_name, u.email AS customer_email
      FROM users u
      JOIN bookings b ON b.user_id = u.id AND b.status = 'confirmed' AND b.checked_in = TRUE
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id AND st.is_custom IS NOT TRUE
      WHERE u.first_visit_thanks_sent = FALSE
      GROUP BY u.id, u.name, u.email
      HAVING MIN(ts.date) = ((NOW() AT TIME ZONE 'Europe/Amsterdam')::date - 1)::text
    `);
    return rows;
  },

  markFirstVisitThanksSent: async (userId) => {
    await pool.query('UPDATE users SET first_visit_thanks_sent = TRUE WHERE id = $1', [userId]);
  },

  // Eenmalige inhaalactie: de cron crashte van 16 t/m 27 sept 2026, dus deze groep
  // heeft de bedankmail gemist. Zij krijgen template 26 (zonder "gisteren"-tekst).
  // Zodra iedereen gevlagd is, is deze query leeg; de code kan daarna weg.
  getUsersNeedingFirstVisitCatchup: async () => {
    const { rows } = await pool.query(`
      SELECT u.id, u.name AS customer_name, u.email AS customer_email
      FROM users u
      JOIN bookings b ON b.user_id = u.id AND b.status = 'confirmed' AND b.checked_in = TRUE
      JOIN time_slots ts ON ts.id = b.time_slot_id
      WHERE u.first_visit_thanks_sent = FALSE
      GROUP BY u.id, u.name, u.email
      HAVING MIN(ts.date) BETWEEN '2026-09-16' AND '2026-09-26'
    `);
    return rows;
  },

  // Messages
  createFeedbackMessage: async ({ userId, guestName, guestEmail, rating, subject, body }) => {
    const { rows } = await pool.query(
      'INSERT INTO messages (user_id, guest_name, guest_email, rating, subject, body) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
      [userId, guestName, guestEmail, rating, subject, body]
    );
    return rows[0];
  },

  createMessage: async (userId, subject, body) => {
    const { rows } = await pool.query(
      'INSERT INTO messages (user_id, subject, body) VALUES ($1, $2, $3) RETURNING *',
      [userId, subject, body]
    );
    return rows[0];
  },

  getMessagesByUser: async (userId) => {
    const { rows } = await pool.query(`
      SELECT m.*,
             COALESCE(json_agg(r ORDER BY r.created_at) FILTER (WHERE r.id IS NOT NULL), '[]') AS replies
      FROM messages m
      LEFT JOIN message_replies r ON r.message_id = m.id
      WHERE m.user_id = $1
      GROUP BY m.id
      ORDER BY m.created_at DESC
    `, [userId]);
    return rows;
  },

  getAllMessages: async () => {
    const { rows } = await pool.query(`
      SELECT m.*,
             COALESCE(u.name, m.guest_name, 'Anoniem')  AS user_name,
             COALESCE(u.email, m.guest_email)           AS user_email,
             COALESCE(json_agg(r ORDER BY r.created_at) FILTER (WHERE r.id IS NOT NULL), '[]') AS replies,
             COUNT(r.id) FILTER (WHERE r.id IS NOT NULL)::int AS reply_count
      FROM messages m
      LEFT JOIN users u ON u.id = m.user_id
      LEFT JOIN message_replies r ON r.message_id = m.id
      GROUP BY m.id, u.name, u.email
      ORDER BY m.is_read ASC, m.created_at DESC
    `);
    return rows;
  },

  getMessageById: async (messageId) => {
    const { rows } = await pool.query(
      `SELECT m.*, COALESCE(u.name, m.guest_name, 'Anoniem') AS user_name, COALESCE(u.email, m.guest_email) AS user_email
       FROM messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = $1`,
      [messageId]
    );
    return rows[0] || null;
  },

  replyToMessage: async (messageId, body, fromAdmin = true) => {
    const { rows } = await pool.query(
      'INSERT INTO message_replies (message_id, body, from_admin) VALUES ($1, $2, $3) RETURNING *',
      [messageId, body, fromAdmin]
    );
    await pool.query('UPDATE messages SET is_read = TRUE WHERE id = $1', [messageId]);
    return rows[0];
  },

  markMessageRead: async (messageId) => {
    await pool.query('UPDATE messages SET is_read = TRUE WHERE id = $1', [messageId]);
  },

  getUnreadMessageCount: async () => {
    const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM messages WHERE is_read = FALSE");
    return rows[0].n;
  },

  // Subscriptions
  getSubscriptionPlans: async () => {
    const { rows } = await pool.query('SELECT * FROM subscription_plans WHERE is_active = TRUE ORDER BY price_cents');
    return rows;
  },

  getActiveSubscription: async (userId) => {
    const { rows } = await pool.query(`
      SELECT s.*, p.name AS plan_name, p.credits_per_month, p.price_cents
      FROM subscriptions s
      JOIN subscription_plans p ON p.id = s.plan_id
      WHERE s.user_id = $1 AND s.status IN ('active', 'past_due')
      ORDER BY s.created_at DESC LIMIT 1
    `, [userId]);
    return rows[0] || null;
  },

  // Membership waarmee geboekt mag worden: alleen 'active'. Een past_due
  // membership (mislukte incasso) blijft zichtbaar in het account maar geeft
  // geen credits of Unlimited-toegang tot de betaling binnen is.
  getEntitledSubscription: async (userId) => {
    const sub = await queries.getActiveSubscription(userId);
    return sub && sub.status === 'active' ? sub : null;
  },

  // Retourneert null als de gebruiker al een lopend abonnement heeft (de
  // partial unique index vangt de race van twee parallel afgeronde Checkouts);
  // de webhook moet het dubbele Stripe-abonnement dan direct opzeggen.
  // status: 'active' zodra de eerste betaling binnen is, anders 'past_due'
  // (SEPA-incasso onderweg): dan nog geen credits/Unlimited-toegang.
  createSubscription: async (userId, planId, stripeSubId, stripeCustomerId, creditsPerMonth, periodEnd, status = 'active') => {
    const creditsRemaining = creditsPerMonth; // null for unlimited
    // Zonder periode-einde van Stripe: één maand vanaf nu (de volgende
    // customer.subscription.updated zet de echte datum)
    periodEnd = validDateOrNull(periodEnd) || new Date(Date.now() + 30 * 86400000);
    const resetAt = periodEnd;
    try {
      const { rows } = await pool.query(`
        INSERT INTO subscriptions (user_id, plan_id, stripe_subscription_id, stripe_customer_id, credits_remaining, credits_reset_at, current_period_end, status, period_started_at, awaiting_first_payment)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), $9) RETURNING *
      `, [userId, planId, stripeSubId, stripeCustomerId, creditsRemaining, resetAt, periodEnd, status, status !== 'active']);
      return rows[0];
    } catch (err) {
      if (err.code === '23505') {
        // Zelfde Stripe-abonnement nogmaals (webhook-retry): idempotent, geef de bestaande rij terug
        const { rows: existing } = await pool.query(
          'SELECT * FROM subscriptions WHERE stripe_subscription_id = $1', [stripeSubId]);
        if (existing[0]) return existing[0];
        return null; // ander abonnement al actief voor deze gebruiker: duplicaat
      }
      throw err;
    }
  },

  updateSubscriptionFromWebhook: async (stripeSubId, status, periodEnd, cancelAtPeriodEnd) => {
    // Zolang de eerste betaling nog onderweg is, mag een tussentijdse
    // 'active' van Stripe het membership niet alvast vrijgeven
    await pool.query(`
      UPDATE subscriptions
      SET status = CASE WHEN $2 = 'active' AND awaiting_first_payment THEN status ELSE $2 END,
          awaiting_first_payment = CASE WHEN $2 = 'expired' THEN FALSE ELSE awaiting_first_payment END,
          current_period_end = COALESCE($3, current_period_end), cancel_at_period_end = $4
      WHERE stripe_subscription_id = $1
    `, [stripeSubId, status, validDateOrNull(periodEnd), cancelAtPeriodEnd]);
  },

  // Eerste incasso (SEPA) alsnog binnen: membership vrijgeven
  // Alleen een membership dat écht nog op zijn eerste betaling wacht: een
  // intussen beëindigd of gepauzeerd membership blijft wat het is.
  markSubscriptionActive: async (stripeSubId) => {
    try {
      const { rows } = await pool.query(
        `UPDATE subscriptions SET status = 'active', awaiting_first_payment = FALSE
         WHERE stripe_subscription_id = $1 AND awaiting_first_payment AND status = 'past_due' RETURNING id`,
        [stripeSubId]
      );
      return rows[0] || null;
    } catch (err) {
      if (err.code !== '23505') throw err;
      // Gebruiker heeft intussen al een ander lopend membership: dit oude
      // niet activeren (anders twee actieve), maar afsluiten
      await pool.query(
        "UPDATE subscriptions SET status = 'expired', awaiting_first_payment = FALSE WHERE stripe_subscription_id = $1",
        [stripeSubId]
      );
      console.error(`Subscription ${stripeSubId}: eerste betaling binnen maar gebruiker heeft al een ander membership - als expired gemarkeerd`);
      return null;
    }
  },

  // Nieuwe periode: credits aanvullen zodra de periode begint (ook als de
  // incasso nog loopt). Idempotent per periode: alleen als de credits nog niet
  // voor deze periode zijn gezet (credits_reset_at = einde van de periode
  // waarvoor de credits gelden). Oud saldo vervalt; alleen een saldo van
  // precies een halve credit gaat mee (1,5 over = gewoon het plan-aantal).
  // Niet bij gepauzeerde of nog niet betaalde memberships.
  renewSubscriptionCredits: async (stripeSubId, creditsPerMonth, periodEnd) => {
    const end = validDateOrNull(periodEnd);
    if (!end) return null;
    const { rows } = await pool.query(`
      UPDATE subscriptions
      SET credits_remaining = $2 + CASE WHEN credits_remaining = 0.5 THEN 0.5 ELSE 0 END,
          period_started_at = COALESCE(credits_reset_at, NOW()),
          credits_reset_at = $3,
          current_period_end = GREATEST(COALESCE(current_period_end, $3), $3)
      WHERE stripe_subscription_id = $1
        AND status = 'active' AND NOT COALESCE(awaiting_first_payment, FALSE)
        AND (credits_reset_at IS NULL OR credits_reset_at < $3::timestamptz - INTERVAL '1 day')
      RETURNING id, credits_remaining
    `, [stripeSubId, creditsPerMonth, end]);
    return rows[0] || null;
  },

  // Admin: credits van een membership handmatig instellen
  setSubscriptionCredits: async (id, credits) => {
    const { rows } = await pool.query(
      `UPDATE subscriptions SET credits_remaining = $2 WHERE id = $1 AND credits_remaining IS NOT NULL RETURNING id, credits_remaining`,
      [id, credits]);
    return rows[0] || null;
  },

  // Verlengingsbetaling binnen: een achterstallig membership weer vrijgeven
  // (niet bij een membership dat nog op zijn allereerste betaling wacht)
  markSubscriptionPaidByStripeId: async (stripeSubId) => {
    await pool.query(
      `UPDATE subscriptions SET status = 'active'
        WHERE stripe_subscription_id = $1 AND status = 'past_due' AND NOT COALESCE(awaiting_first_payment, FALSE)`,
      [stripeSubId]);
  },

  deductCredits: async (userId, creditsToUse) => {
    const { rows } = await pool.query(`
      UPDATE subscriptions
      SET credits_remaining = credits_remaining - $2
      WHERE user_id = $1 AND status = 'active' AND credits_remaining >= $2
      RETURNING *
    `, [userId, creditsToUse]);
    return rows[0] || null;
  },

  // Credits terugzetten, maar alleen als ze in de lópende periode zijn
  // afgeschreven: credits van een vorige maand zijn bij de reset vervallen en
  // komen via annuleren niet alsnog terug (anders zou je ze kunnen opsparen
  // door vlak voor de reset ver vooruit te boeken en daarna te annuleren).
  restoreCredits: async (userId, credits, deductedAt = null) => {
    const { rows } = await pool.query(`
      UPDATE subscriptions
      SET credits_remaining = credits_remaining + $2
      WHERE user_id = $1 AND status IN ('active', 'past_due', 'paused')
        AND COALESCE($3::timestamptz, NOW()) >= COALESCE(period_started_at, credits_reset_at - INTERVAL '1 month', '-infinity'::timestamptz)
      RETURNING *
    `, [userId, credits, deductedAt]);
    return rows[0] || null;
  },

  cancelSubscription: async (userId, endsAt = null) => {
    await pool.query(`
      UPDATE subscriptions SET cancel_at_period_end = TRUE, ends_at = $2
      WHERE user_id = $1 AND status IN ('active', 'past_due')
    `, [userId, endsAt]);
  },

  // Bevestigde toekomstige boekingen die met dit membership zijn betaald
  // (credits of Unlimited), vanaf vandaag (NL-datum)
  getConfirmedBookingsForSubscription: async (subscriptionId) => {
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' });
    const { rows } = await pool.query(`
      SELECT b.*, u.name AS customer_name, u.email AS customer_email,
             ts.date, ts.start_time, ts.end_time, st.name AS session_name
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.subscription_id = $1 AND b.status = 'confirmed' AND ts.date >= $2
      ORDER BY ts.date, ts.start_time
    `, [subscriptionId, today]);
    return rows;
  },

  getSubscriptionByStripeId: async (stripeSubId) => {
    const { rows } = await pool.query('SELECT * FROM subscriptions WHERE stripe_subscription_id = $1', [stripeSubId]);
    return rows[0] || null;
  },

  // Punch passes (strippenkaart)
  getPunchPassBundles: async () => {
    const { rows } = await pool.query('SELECT * FROM punch_pass_bundles WHERE is_active = TRUE ORDER BY price_cents');
    return rows;
  },

  getAllPunchPassBundles: async () => {
    const { rows } = await pool.query('SELECT * FROM punch_pass_bundles ORDER BY price_cents');
    return rows;
  },

  getPunchPassBundleById: async (id) => {
    const { rows } = await pool.query('SELECT * FROM punch_pass_bundles WHERE id = $1', [id]);
    return rows[0] || null;
  },

  updatePunchPassBundle: async (id, { name, credits, price_cents, is_active }) => {
    const { rows } = await pool.query(`
      UPDATE punch_pass_bundles
      SET name = COALESCE($2, name),
          credits = COALESCE($3, credits),
          price_cents = COALESCE($4, price_cents),
          is_active = COALESCE($5, is_active)
      WHERE id = $1 RETURNING *
    `, [id, name, credits, price_cents, is_active]);
    return rows[0] || null;
  },

  createPunchPass: async (userId, { bundle_name, credits, price_cents }, paymentIntentId) => {
    const { rows } = await pool.query(`
      INSERT INTO punch_passes (user_id, bundle_name, credits, credits_remaining, price_cents, stripe_payment_intent_id, expires_at)
      VALUES ($1, $2, $3, $3, $4, $5, NOW() + interval '1 year')
      ON CONFLICT (stripe_payment_intent_id) DO NOTHING
      RETURNING *
    `, [userId, bundle_name, credits, price_cents, paymentIntentId]);
    return rows[0] || null;
  },

  getActivePunchPasses: async (userId) => {
    const { rows } = await pool.query(`
      SELECT * FROM punch_passes
      WHERE user_id = $1 AND credits_remaining > 0 AND expires_at > NOW()
      ORDER BY expires_at
    `, [userId]);
    return rows;
  },

  // Credits zijn persoonlijk: max 1 credits-/membershipboeking per gebruiker per
  // sessie, anders kan één kaart meerdere plekken in dezelfde sessie dekken.
  // NULL-intent = bevestigd zonder Stripe-betaling (credits, unlimited of gratis pad).
  hasCreditsBookingForSlot: async (userId, slotId) => {
    const { rows } = await pool.query(`
      SELECT 1 FROM bookings
      WHERE user_id = $1 AND time_slot_id = $2 AND status = 'confirmed'
        AND (credits_used > 0 OR stripe_payment_intent_id IS NULL)
      LIMIT 1
    `, [userId, slotId]);
    return !!rows[0];
  },

  // ─── Buddy's ──────────────────────────────────────────────────────────────
  // Alleen matchen op het begin van een naam of een los woord erin: zo kun je
  // iemand opzoeken die je kent, maar niet met "a", "e", "n" het hele
  // ledenbestand afscrapen.
  searchBuddyUsers: async (userId, q) => {
    const esc = q.replace(/[\\%_]/g, '\\$&');
    const { rows } = await pool.query(`
      SELECT u.id, u.name,
        (SELECT bd.status FROM buddies bd
          WHERE (bd.requester_id = $1 AND bd.addressee_id = u.id)
             OR (bd.requester_id = u.id AND bd.addressee_id = $1)
          LIMIT 1) AS buddy_status
      FROM users u
      WHERE u.id <> $1 AND (u.name ILIKE $2 OR u.name ILIKE $3)
      ORDER BY u.name
      LIMIT 10
    `, [userId, esc + '%', '% ' + esc + '%']);
    return rows;
  },

  getBuddyRelations: async (userId) => {
    const { rows } = await pool.query(`
      SELECT bd.id, bd.status, bd.requester_id, bd.addressee_id,
             CASE WHEN bd.requester_id = $1 THEN a.name ELSE r.name END AS other_name,
             CASE WHEN bd.requester_id = $1 THEN bd.addressee_id ELSE bd.requester_id END AS other_id
      FROM buddies bd
      JOIN users r ON r.id = bd.requester_id
      JOIN users a ON a.id = bd.addressee_id
      WHERE bd.requester_id = $1 OR bd.addressee_id = $1
      ORDER BY bd.created_at DESC
    `, [userId]);
    return rows;
  },

  getBuddyBetween: async (userA, userB) => {
    const { rows } = await pool.query(`
      SELECT * FROM buddies
      WHERE (requester_id = $1 AND addressee_id = $2)
         OR (requester_id = $2 AND addressee_id = $1)
    `, [userA, userB]);
    return rows[0];
  },

  createBuddyRequest: async (requesterId, addresseeId) => {
    const { rows } = await pool.query(
      `INSERT INTO buddies (requester_id, addressee_id) VALUES ($1, $2)
       ON CONFLICT (requester_id, addressee_id) DO NOTHING RETURNING *`,
      [requesterId, addresseeId]
    );
    return rows[0];
  },

  acceptBuddy: async (buddyRowId, userId) => {
    const { rows } = await pool.query(
      `UPDATE buddies SET status = 'accepted', accepted_at = NOW()
       WHERE id = $1 AND addressee_id = $2 AND status = 'pending' RETURNING *`,
      [buddyRowId, userId]
    );
    return rows[0];
  },

  deleteBuddy: async (buddyRowId, userId) => {
    const { rows } = await pool.query(
      `DELETE FROM buddies WHERE id = $1 AND (requester_id = $2 OR addressee_id = $2) RETURNING id`,
      [buddyRowId, userId]
    );
    return !!rows[0];
  },

  // Aankomende bevestigde boekingen van geaccepteerde buddy's, per slot
  getBuddyUpcomingSessions: async (userId) => {
    const { rows } = await pool.query(`
      SELECT b.time_slot_id AS slot_id, u.name
      FROM buddies bd
      JOIN users u ON u.id = CASE WHEN bd.requester_id = $1 THEN bd.addressee_id ELSE bd.requester_id END
      JOIN bookings b ON b.user_id = u.id AND b.status = 'confirmed'
      JOIN time_slots ts ON ts.id = b.time_slot_id
      WHERE (bd.requester_id = $1 OR bd.addressee_id = $1)
        AND bd.status = 'accepted'
        AND ts.is_cancelled = FALSE
        AND (ts.date::text || ' ' || ts.end_time)::timestamp > NOW() AT TIME ZONE 'Europe/Amsterdam'
      ORDER BY ts.date, ts.start_time
    `, [userId]);
    return rows;
  },

  getUserPunchPasses: async (userId) => {
    const { rows } = await pool.query(`
      SELECT * FROM punch_passes WHERE user_id = $1 AND refunded_at IS NULL ORDER BY created_at DESC
    `, [userId]);
    return rows;
  },

  getAllPunchPasses: async () => {
    const { rows } = await pool.query(`
      SELECT pp.*, u.name AS user_name, u.email AS user_email
      FROM punch_passes pp
      JOIN users u ON u.id = pp.user_id
      ORDER BY pp.created_at DESC
    `);
    return rows;
  },

  deductPunchPassCredits: async (userId, creditsToUse) => {
    const { rows } = await pool.query(`
      UPDATE punch_passes
      SET credits_remaining = credits_remaining - $2
      WHERE id = (
        SELECT id FROM punch_passes
        WHERE user_id = $1 AND credits_remaining >= $2 AND expires_at > NOW()
        ORDER BY expires_at LIMIT 1
      )
      RETURNING *
    `, [userId, creditsToUse]);
    return rows[0] || null;
  },

  restorePunchPassCredits: async (punchPassId, credits) => {
    const { rows } = await pool.query(`
      UPDATE punch_passes
      SET credits_remaining = LEAST(credits_remaining + $2, credits)
      WHERE id = $1 AND refunded_at IS NULL AND expires_at > NOW() RETURNING *
    `, [punchPassId, credits]);
    return rows[0] || null;
  },

  revokePunchPassByPaymentIntent: async (paymentIntentId) => {
    const { rows } = await pool.query(`
      UPDATE punch_passes
      SET credits_remaining = 0, refunded_at = COALESCE(refunded_at, NOW())
      WHERE stripe_payment_intent_id = $1 RETURNING *
    `, [paymentIntentId]);
    return rows[0] || null;
  },

  // Cadeaubon waarvan de aankoop (volledig) is terugbetaald: saldo intrekken
  revokeGiftCardByPaymentIntent: async (paymentIntentId) => {
    const { rows } = await pool.query(`
      UPDATE gift_cards
      SET remaining_amount_cents = 0, status = 'expired', refunded_at = NOW()
      WHERE stripe_payment_intent_id = $1 AND status IN ('active', 'depleted') RETURNING *
    `, [paymentIntentId]);
    return rows[0] || null;
  },

  // enforcePeriod: alleen bij annulering door de klant zelf geldt de regel
  // "credits uit een vorige maand komen niet terug" (anti-opsparen). Annuleert
  // SOKI (slot weg, admin, einde membership, refund), dan altijd terugzetten.
  restoreCreditsForBooking: async (booking, { enforcePeriod = false } = {}) => {
    if (!booking || !(booking.credits_used > 0)) return null;
    // Atomaire claim: dubbel aanroepen (parallelle cancel, of klant + admin
    // tegelijk) stort nooit dubbel terug.
    const { rows: claim } = await pool.query(
      `UPDATE bookings SET credits_restored = TRUE
       WHERE id = $1 AND COALESCE(credits_restored, FALSE) = FALSE RETURNING id`,
      [booking.id]
    );
    if (!claim[0]) return null;
    if (booking.punch_pass_id) {
      return queries.restorePunchPassCredits(booking.punch_pass_id, booking.credits_used);
    }
    const deductedAt = enforcePeriod ? (booking.credits_deducted_at || booking.created_at || null) : null;
    return queries.restoreCredits(booking.user_id, booking.credits_used, deductedAt);
  },

  getAllSubscriptions: async () => {
    const { rows } = await pool.query(`
      SELECT s.*, u.name AS user_name, u.email AS user_email, p.name AS plan_name, p.price_cents
      FROM subscriptions s
      JOIN users u ON u.id = s.user_id
      JOIN subscription_plans p ON p.id = s.plan_id
      ORDER BY s.created_at DESC
    `);
    return rows;
  },

  getSubscriptionById: async (id) => {
    const { rows } = await pool.query(`
      SELECT s.*, u.name AS user_name, u.email AS user_email, p.name AS plan_name
      FROM subscriptions s
      JOIN users u ON u.id = s.user_id
      JOIN subscription_plans p ON p.id = s.plan_id
      WHERE s.id = $1
    `, [id]);
    return rows[0] || null;
  },

  listSubscriptionsByStatus: async (statuses) => {
    const { rows } = await pool.query(`
      SELECT s.*, u.email AS user_email
      FROM subscriptions s
      JOIN users u ON u.id = s.user_id
      WHERE s.status = ANY($1) AND s.stripe_subscription_id IS NOT NULL
    `, [statuses]);
    return rows;
  },

  markSubscriptionPaused: async (id, resumesAt) => {
    await pool.query(`
      UPDATE subscriptions
      SET status = 'paused', paused_at = NOW(), pause_resumes_at = $2
      WHERE id = $1
    `, [id, resumesAt || null]);
  },

  markSubscriptionResumed: async (id) => {
    await pool.query(`
      UPDATE subscriptions
      SET status = 'active', paused_at = NULL, pause_resumes_at = NULL
      WHERE id = $1
    `, [id]);
  },

  markSubscriptionResumedByStripeId: async (stripeSubId) => {
    await pool.query(`
      UPDATE subscriptions
      SET status = 'active', paused_at = NULL, pause_resumes_at = NULL
      WHERE stripe_subscription_id = $1
    `, [stripeSubId]);
  },

  // ─── Walk-in booking flow ────────────────────────────────────────────────
  createGuestUser: async (name, email) => {
    const { rows } = await pool.query(
      'INSERT INTO users (name, email) VALUES ($1, $2) RETURNING id, name, email',
      [name, email]
    );
    return rows[0];
  },

  getUpcomingSlotsWithSpots: async () => {
    const { rows } = await pool.query(`
      SELECT
        ts.id,
        ts.date,
        ts.start_time,
        ts.end_time,
        ts.edition,
        COALESCE(ts.price_cents, st.price_cents) AS price_cents,
        st.duration_min,
        st.id            AS session_type_id,
        st.name          AS session_name,
        COALESCE(ts.max_capacity, st.max_capacity) AS capacity,
        COALESCE(ts.max_capacity, st.max_capacity) - COALESCE((
          SELECT SUM(group_size) FROM bookings b
          WHERE b.time_slot_id = ts.id
            AND b.status != 'cancelled'
            AND (b.hold_until IS NULL OR b.hold_until > NOW())
        ), 0)::int AS spots_left
      FROM time_slots ts
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE ts.is_cancelled = FALSE
        AND ts.is_private = FALSE
        -- date/start_time zijn VARCHAR; vergelijk als timestamp in NL-tijd (server draait in UTC)
        AND (ts.date::text || ' ' || ts.end_time)::timestamp > NOW() AT TIME ZONE 'Europe/Amsterdam'
      ORDER BY ts.date, ts.start_time
    `);
    return rows;
  },

  createWalkinBookingWithHold: async (userId, slotId, groupSize, totalCents, holdMinutes) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: slotRows } = await client.query(`
        SELECT ts.id, COALESCE(ts.max_capacity, st.max_capacity) AS capacity
        FROM time_slots ts
        JOIN session_types st ON st.id = ts.session_type_id
        WHERE ts.id = $1 AND ts.is_cancelled = FALSE
        FOR UPDATE OF ts
      `, [slotId]);
      if (!slotRows[0]) throw Object.assign(new Error('Slot not found'), { code: 'SLOT_NOT_FOUND' });
      const { capacity } = slotRows[0];
      const { rows: countRows } = await client.query(
        `SELECT COALESCE(SUM(group_size), 0)::int AS booked
         FROM bookings
         WHERE time_slot_id = $1 AND status != 'cancelled'
           AND (hold_until IS NULL OR hold_until > NOW())`,
        [slotId]
      );
      if (countRows[0].booked + groupSize > capacity) {
        throw Object.assign(new Error(`Only ${capacity - countRows[0].booked} spot(s) left`), { code: 'NO_CAPACITY' });
      }
      const holdUntil = holdMinutes > 0 ? new Date(Date.now() + holdMinutes * 60 * 1000) : null;
      const status = totalCents === 0 ? 'confirmed' : 'pending';
      const { rows } = await client.query(
        `INSERT INTO bookings (user_id, time_slot_id, group_size, total_cents, status, hold_until, is_walkin)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE) RETURNING id, status`,
        [userId, slotId, groupSize, totalCents, status, holdUntil]
      );
      await client.query('COMMIT');
      return rows[0];
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  expireStaleHolds: async () => {
    const { rowCount } = await pool.query(`
      UPDATE bookings SET status = 'cancelled', cancel_reason = 'unpaid'
      WHERE status = 'pending' AND is_walkin = TRUE
        AND hold_until IS NOT NULL AND hold_until < NOW()
    `);
    return rowCount;
  },

  countUserFreeSlotBookings: async (userId) => {
    const { rows } = await pool.query(`
      SELECT COUNT(*)::int AS n
      FROM bookings b
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.user_id = $1
        AND (b.status != 'cancelled' OR b.checked_in = TRUE)
        AND COALESCE(ts.price_cents, st.price_cents) = 0
    `, [userId]);
    return rows[0].n;
  },

  // Atomair claimen vóór het mailen: alleen de eerste aanroep wint, zodat
  // webhook en /confirm nooit allebei een bevestigingsmail sturen.
  claimConfirmationSend: async (bookingId) => {
    const { rows } = await pool.query(
      'UPDATE bookings SET confirmation_sent = TRUE WHERE id = $1 AND confirmation_sent = FALSE RETURNING id',
      [bookingId]
    );
    return !!rows[0];
  },

  unclaimConfirmationSend: async (bookingId) => {
    await pool.query('UPDATE bookings SET confirmation_sent = FALSE WHERE id = $1', [bookingId]);
  },

  confirmWalkinBooking: async (bookingId, paymentIntentId) => {
    // Guard op status: een verlopen/geannuleerde walk-in mag niet alsnog
    // bevestigd worden door een late betaling. Retourneert of het gelukt is.
    const { rows } = await pool.query(
      "UPDATE bookings SET status = 'confirmed', hold_until = NULL, stripe_payment_status = 'succeeded', stripe_payment_intent_id = COALESCE($2, stripe_payment_intent_id) WHERE id = $1 AND status = 'pending' RETURNING id",
      [bookingId, paymentIntentId || null]
    );
    return !!rows[0];
  },

  getBookingBasic: async (id) => {
    const { rows } = await pool.query(`
      SELECT b.id, b.status, b.total_cents, b.hold_until, b.stripe_payment_status,
             ts.date, ts.start_time, ts.end_time,
             st.name AS session_name,
             u.name AS customer_name, u.email AS customer_email
      FROM bookings b
      JOIN time_slots ts   ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      JOIN users u          ON u.id = b.user_id
      WHERE b.id = $1
    `, [id]);
    return rows[0] || null;
  },

  // Waiver - COALESCE: een tweede ondertekening mag de oorspronkelijke
  // (juridisch relevante) tekendatum nooit overschrijven.
  signWaiver: async (userId) => {
    await pool.query('UPDATE users SET waiver_signed_at = COALESCE(waiver_signed_at, NOW()) WHERE id = $1', [userId]);
  },

  // Waitlist
  joinWaitlist: async (userId, slotId, groupSize, totalCents, paymentIntentId) => {
    const { rows } = await pool.query(
      `INSERT INTO waitlist (user_id, time_slot_id, group_size, total_cents, stripe_payment_intent_id, stripe_payment_status)
       VALUES ($1, $2, $3, $4, $5, 'pending')
       ON CONFLICT (user_id, time_slot_id) DO NOTHING RETURNING *`,
      [userId, slotId, groupSize, totalCents, paymentIntentId]
    );
    return rows[0] || null;
  },

  markWaitlistPaidById: async (id) => {
    await pool.query("UPDATE waitlist SET stripe_payment_status = 'paid' WHERE id = $1", [id]);
  },

  markWaitlistPaid: async (paymentIntentId) => {
    await pool.query(
      "UPDATE waitlist SET stripe_payment_status = 'paid' WHERE stripe_payment_intent_id = $1",
      [paymentIntentId]
    );
  },

  getWaitlistEntryByPaymentIntent: async (paymentIntentId) => {
    const { rows } = await pool.query(
      `SELECT w.*, u.name AS customer_name, u.email AS customer_email,
              ts.date, ts.start_time, ts.end_time, st.name AS session_name, COALESCE(ts.price_cents, st.price_cents) AS price_cents
       FROM waitlist w
       JOIN users u ON u.id = w.user_id
       JOIN time_slots ts ON ts.id = w.time_slot_id
       JOIN session_types st ON st.id = ts.session_type_id
       WHERE w.stripe_payment_intent_id = $1`,
      [paymentIntentId]
    );
    return rows[0] || null;
  },

  getFirstPaidWaitlistUser: async (slotId) => {
    const { rows } = await pool.query(`
      SELECT w.id, w.user_id, w.group_size, w.total_cents, w.stripe_payment_intent_id,
             u.name AS customer_name, u.email AS customer_email
      FROM waitlist w
      JOIN users u ON u.id = w.user_id
      WHERE w.time_slot_id = $1
        AND w.stripe_payment_status = 'paid'
        AND w.claimed_booking_id IS NULL
        AND w.notified_at IS NULL
      ORDER BY w.created_at ASC
      LIMIT 1
    `, [slotId]);
    return rows[0] || null;
  },

  // Atomair: alleen de eerste claim wint. Twee gelijktijdige annuleringen op
  // hetzelfde slot zouden anders dezelfde betaalde entry allebei promoveren
  // (twee boekingen op één betaling). Retourneert of de claim gelukt is.
  claimWaitlistEntry: async (waitlistId, bookingId) => {
    const { rows } = await pool.query(
      'UPDATE waitlist SET claimed_booking_id = $2, notified_at = NOW() WHERE id = $1 AND claimed_booking_id IS NULL RETURNING id',
      [waitlistId, bookingId]
    );
    return !!rows[0];
  },

  leaveWaitlist: async (userId, slotId) => {
    const { rows } = await pool.query(
      'DELETE FROM waitlist WHERE user_id = $1 AND time_slot_id = $2 RETURNING *',
      [userId, slotId]
    );
    return rows[0] || null;
  },

  getWaitlistEntry: async (userId, slotId) => {
    const { rows } = await pool.query(
      'SELECT * FROM waitlist WHERE user_id = $1 AND time_slot_id = $2',
      [userId, slotId]
    );
    return rows[0] || null;
  },

  getWaitlistPosition: async (userId, slotId) => {
    const entry = await pool.query(
      'SELECT created_at FROM waitlist WHERE user_id = $1 AND time_slot_id = $2',
      [userId, slotId]
    );
    if (!entry.rows[0]) return { position: null, total: 0 };
    const pos = await pool.query(
      'SELECT COUNT(*)::int AS position FROM waitlist WHERE time_slot_id = $1 AND created_at <= $2',
      [slotId, entry.rows[0].created_at]
    );
    const tot = await pool.query(
      'SELECT COUNT(*)::int AS total FROM waitlist WHERE time_slot_id = $1',
      [slotId]
    );
    return { position: pos.rows[0].position, total: tot.rows[0].total };
  },

  getWaitlistForSlot: async (slotId) => {
    const { rows } = await pool.query(`
      SELECT w.id, w.user_id, w.created_at, w.notified_at, w.group_size, w.total_cents, w.stripe_payment_status, w.claimed_booking_id,
             u.name AS customer_name, u.email AS customer_email
      FROM waitlist w
      JOIN users u ON u.id = w.user_id
      WHERE w.time_slot_id = $1
      ORDER BY w.created_at ASC
    `, [slotId]);
    return rows;
  },

  getFirstUnnotifiedWaitlistUser: async (slotId) => {
    const { rows } = await pool.query(`
      SELECT w.id, w.user_id, u.name AS customer_name, u.email AS customer_email
      FROM waitlist w
      JOIN users u ON u.id = w.user_id
      WHERE w.time_slot_id = $1 AND w.notified_at IS NULL AND w.stripe_payment_status != 'paid'
      ORDER BY w.created_at ASC
      LIMIT 1
    `, [slotId]);
    return rows[0] || null;
  },

  markWaitlistNotified: async (waitlistId) => {
    await pool.query('UPDATE waitlist SET notified_at = NOW() WHERE id = $1', [waitlistId]);
  },

  // Betaalde wachtlijstplekken waarvan de sessie al begonnen is en die nooit
  // tot een boeking zijn gepromoveerd: die horen automatisch terugbetaald te
  // worden (de klant is "charged upfront, refunded if never claimed").
  getExpiredPaidWaitlistEntries: async () => {
    const { rows } = await pool.query(`
      SELECT w.id, w.user_id, w.total_cents, w.stripe_payment_intent_id,
             u.name AS customer_name, u.email AS customer_email,
             ts.date, ts.start_time, ts.end_time, st.name AS session_name
      FROM waitlist w
      JOIN users u ON u.id = w.user_id
      JOIN time_slots ts ON ts.id = w.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE w.stripe_payment_status = 'paid'
        AND w.claimed_booking_id IS NULL
        AND w.stripe_payment_intent_id IS NOT NULL
        AND (ts.date::text || ' ' || ts.start_time)::timestamp < NOW() AT TIME ZONE 'Europe/Amsterdam'
    `);
    return rows;
  },

  getUserWaitlist: async (userId) => {
    const { rows } = await pool.query(`
      SELECT w.id, w.time_slot_id, w.created_at, w.group_size, w.total_cents, w.stripe_payment_status, w.claimed_booking_id,
             ts.date, ts.start_time, ts.end_time,
             st.name AS session_name, st.color,
             (SELECT COUNT(*)::int FROM waitlist w2 WHERE w2.time_slot_id = w.time_slot_id AND w2.created_at <= w.created_at) AS queue_position
      FROM waitlist w
      JOIN time_slots ts ON ts.id = w.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE w.user_id = $1 AND ts.date >= CURRENT_DATE::text AND ts.is_cancelled = FALSE
      ORDER BY ts.date ASC, ts.start_time ASC
    `, [userId]);
    return rows;
  },

  deleteUser: async (userId) => {
    // GDPR: remove personal content, anonymise the account row.
    // Bookings stay (anonymised via the users row) for the 7-year fiscal
    // retention duty; gift cards are financial records and stay too.

    // Lopend abonnement éérst bij Stripe opzeggen: na anonimisering is er geen
    // account meer om vanuit op te zeggen en zou Stripe eeuwig blijven incasseren.
    // Een Stripe-fout (behalve 'bestaat niet meer') blokkeert de verwijdering,
    // zodat de klant het opnieuw kan proberen i.p.v. stilletjes door te betalen.
    const { rows: subs } = await pool.query(
      `SELECT id, stripe_subscription_id FROM subscriptions
       WHERE user_id = $1 AND status IN ('active', 'past_due', 'paused') AND stripe_subscription_id IS NOT NULL`,
      [userId]
    );
    for (const sub of subs) {
      try {
        await stripe.subscriptions.cancel(sub.stripe_subscription_id);
      } catch (e) {
        if (e.code !== 'resource_missing') throw e;
      }
      await pool.query("UPDATE subscriptions SET status = 'expired', cancel_at_period_end = FALSE WHERE id = $1", [sub.id]);
    }

    // Vooruitbetaalde, nog niet geclaimde wachtlijstplekken terugbetalen vóór
    // verwijdering - anders verdwijnt het enige record dat recht op refund geeft.
    const { rows: paidWaits } = await pool.query(
      `SELECT id, stripe_payment_intent_id FROM waitlist
       WHERE user_id = $1 AND claimed_booking_id IS NULL
         AND stripe_payment_status = 'paid' AND stripe_payment_intent_id IS NOT NULL`,
      [userId]
    );
    for (const w of paidWaits) {
      try {
        await stripe.refunds.create({ payment_intent: w.stripe_payment_intent_id });
        await pool.query("UPDATE waitlist SET stripe_payment_status = 'refunded' WHERE id = $1", [w.id]);
      } catch (e) {
        if (e.code === 'charge_already_refunded') {
          await pool.query("UPDATE waitlist SET stripe_payment_status = 'refunded' WHERE id = $1", [w.id]);
        } else {
          // Rij bewust laten staan (de delete hieronder slaat 'paid' over)
          console.error(`Wachtlijst-refund bij accountverwijdering mislukt (entry ${w.id}):`, e.message);
        }
      }
    }

    await pool.query('DELETE FROM messages WHERE user_id = $1', [userId]); // replies cascade
    await pool.query(
      `DELETE FROM waitlist WHERE user_id = $1 AND claimed_booking_id IS NULL
         AND stripe_payment_status IS DISTINCT FROM 'paid'`,
      [userId]
    );
    await pool.query(
      "UPDATE users SET name = 'Deleted User', email = 'deleted_' || id || '@deleted.local', password_hash = 'DELETED', google_id = NULL, admin_notes = NULL, admin_notes_private = NULL, token_version = token_version + 1 WHERE id = $1",
      [userId]
    );
  },

  getUserDataExport: async (userId) => {
    const { rows: userRows } = await pool.query(
      'SELECT id, name, email, created_at, waiver_signed_at FROM users WHERE id = $1', [userId]
    );
    const user = userRows[0];
    if (!user) return { user: null };

    const [bookings, sub, messages, waitlist, giftCards, milestones] = await Promise.all([
      pool.query(`
        SELECT b.id, b.group_size, b.total_cents, b.status, b.created_at,
               ts.date, ts.start_time, ts.end_time, st.name AS session_name
        FROM bookings b
        JOIN time_slots ts ON ts.id = b.time_slot_id
        JOIN session_types st ON st.id = ts.session_type_id
        WHERE b.user_id = $1
        ORDER BY b.created_at DESC
      `, [userId]),
      pool.query('SELECT status, current_period_end FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [userId]),
      pool.query(`
        SELECT m.id, m.subject, m.body, m.created_at,
               COALESCE(json_agg(json_build_object('body', r.body, 'from_admin', r.from_admin, 'created_at', r.created_at))
                        FILTER (WHERE r.id IS NOT NULL), '[]') AS replies
        FROM messages m
        LEFT JOIN message_replies r ON r.message_id = m.id
        WHERE m.user_id = $1
        GROUP BY m.id ORDER BY m.created_at DESC
      `, [userId]),
      pool.query(`
        SELECT w.created_at, w.group_size, w.total_cents, ts.date, ts.start_time, st.name AS session_name
        FROM waitlist w
        JOIN time_slots ts ON ts.id = w.time_slot_id
        JOIN session_types st ON st.id = ts.session_type_id
        WHERE w.user_id = $1 ORDER BY w.created_at DESC
      `, [userId]),
      pool.query(`
        SELECT code, initial_amount_cents, remaining_amount_cents, status, created_at, expires_at,
               (purchaser_email = $1) AS purchased_by_me
        FROM gift_cards WHERE purchaser_email = $1 OR recipient_email = $1
      `, [user.email]),
      pool.query('SELECT milestone, achieved_at, redeemed_at FROM user_milestones WHERE user_id = $1 ORDER BY milestone', [userId]),
    ]);

    return {
      user,
      bookings:     bookings.rows,
      subscription: sub.rows[0] || null,
      messages:     messages.rows,
      waitlist:     waitlist.rows,
      gift_cards:   giftCards.rows,
      milestones:   milestones.rows,
    };
  },

  getAnalytics: async () => {
    const [total, confirmed, revenue, giftRevenue, punchRevenue, memberRevenue, perType, perWeek, avgGroup, cancelRate, optIns, buddyStats, visitors] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS n FROM bookings WHERE status != 'cancelled'"),
      pool.query("SELECT COUNT(*)::int AS n FROM bookings WHERE status = 'confirmed'"),
      // Alleen echt via Stripe betaalde boekingen, zie utils/revenue.js
      pool.query(`
        SELECT COALESCE(SUM(${require('../utils/revenue').bookingRevenueSql('b')}), 0)::int AS n
        FROM bookings b WHERE b.status IN ('confirmed', 'cancelled') AND b.stripe_payment_intent_id IS NOT NULL
      `),
      pool.query('SELECT COALESCE(SUM(initial_amount_cents),0)::int AS n FROM gift_cards WHERE stripe_payment_intent_id IS NOT NULL AND refunded_at IS NULL'),
      pool.query('SELECT COALESCE(SUM(price_cents),0)::int AS n FROM punch_passes WHERE stripe_payment_intent_id IS NOT NULL AND refunded_at IS NULL'),
      pool.query('SELECT COALESCE(SUM(amount_cents - refunded_cents),0)::int AS n FROM membership_payments'),
      pool.query(`
        SELECT st.name, COUNT(b.id)::int AS count
        FROM session_types st
        LEFT JOIN time_slots ts ON ts.session_type_id = st.id
        LEFT JOIN bookings b ON b.time_slot_id = ts.id AND b.status != 'cancelled'
        GROUP BY st.id, st.name ORDER BY count DESC
      `),
      pool.query(`
        SELECT TO_CHAR(ts.date::date, 'IYYY-"W"IW') AS week, COUNT(b.id)::int AS count
        FROM bookings b
        JOIN time_slots ts ON ts.id = b.time_slot_id
        WHERE b.status != 'cancelled'
          AND ts.date >= TO_CHAR(CURRENT_DATE - INTERVAL '8 weeks', 'YYYY-MM-DD')
        GROUP BY week ORDER BY week
      `),
      pool.query("SELECT COALESCE(AVG(group_size),0)::numeric(4,1) AS n FROM bookings WHERE status != 'cancelled'"),
      pool.query("SELECT COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled, COUNT(*)::int AS total FROM bookings WHERE COALESCE(cancel_reason, '') <> 'unpaid'"),
      pool.query('SELECT COUNT(*)::int AS n FROM users WHERE marketing_opt_in_at IS NOT NULL'),
      // Buddy's: klanten met 1 of meer geaccepteerde buddy's (per kant geteld)
      pool.query(`
        WITH per_user AS (
          SELECT user_id, COUNT(*)::int AS n FROM (
            SELECT requester_id AS user_id FROM buddies WHERE status = 'accepted'
            UNION ALL
            SELECT addressee_id FROM buddies WHERE status = 'accepted'
          ) x GROUP BY user_id
        )
        SELECT
          (SELECT COUNT(*)::int FROM per_user)                       AS with_buddy,
          (SELECT COUNT(*)::int FROM per_user WHERE n >= 2)          AS with_multiple,
          (SELECT COUNT(*)::int FROM buddies WHERE status = 'accepted') AS pairs,
          (SELECT COUNT(*)::int FROM buddies WHERE status = 'pending')  AS pending,
          (SELECT COUNT(*)::int FROM users)                          AS total_users`),
      // Bezoekers: bevestigde boekingen van sessies die al begonnen zijn.
      // Bij een privé sessie telt het echte aantal personen (party_size).
      pool.query(`
        SELECT
          COALESCE(SUM(COALESCE(b.party_size, b.group_size)), 0)::int AS persons,
          COUNT(*)::int                                               AS bookings,
          COUNT(DISTINCT b.user_id)::int                              AS customers,
          COALESCE(SUM(COALESCE(b.party_size, b.group_size)) FILTER (
            WHERE ts.date >= to_char(date_trunc('month', NOW() AT TIME ZONE 'Europe/Amsterdam'), 'YYYY-MM-DD')
          ), 0)::int                                                  AS persons_month
        FROM bookings b
        JOIN time_slots ts ON ts.id = b.time_slot_id
        WHERE b.status = 'confirmed'
          AND (ts.date || ' ' || ts.start_time) <= to_char(NOW() AT TIME ZONE 'Europe/Amsterdam', 'YYYY-MM-DD HH24:MI')`),
    ]);
    return {
      totalBookings:     total.rows[0].n,
      confirmedBookings: confirmed.rows[0].n,
      totalRevenue:      revenue.rows[0].n + giftRevenue.rows[0].n + punchRevenue.rows[0].n + memberRevenue.rows[0].n,
      membershipRevenue: memberRevenue.rows[0].n,
      giftCardRevenue:   giftRevenue.rows[0].n,
      punchPassRevenue:  punchRevenue.rows[0].n,
      bookingsPerType:   perType.rows,
      bookingsPerWeek:   perWeek.rows,
      avgGroupSize:      avgGroup.rows[0].n,
      cancellationRate:  cancelRate.rows[0],
      marketingOptIns:   optIns.rows[0].n,
      buddies:           buddyStats.rows[0],
      visitors:          visitors.rows[0],
    };
  },

  // Staff
  getAllStaff: async () => {
    const { rows } = await pool.query(`SELECT id, name, email, is_active, ${STAFF_PERM_COLUMNS.join(', ')}, created_at FROM staff_users ORDER BY name`);
    return rows;
  },

  getStaffByEmail: async (email) => {
    const { rows } = await pool.query('SELECT * FROM staff_users WHERE LOWER(email) = LOWER(TRIM($1))', [email]);
    return rows[0] || null;
  },

  getStaffById: async (id) => {
    const { rows } = await pool.query('SELECT * FROM staff_users WHERE id = $1', [id]);
    return rows[0] || null;
  },

  createStaff: async (name, email, passwordHash) => {
    const { rows } = await pool.query(
      'INSERT INTO staff_users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id',
      [name, email, passwordHash]
    );
    return rows[0];
  },

  // Alleen meegestuurde velden wijzigen (undefined/null = ongewijzigd)
  updateStaffPermissions: async (id, fields) => {
    const cols = ['is_active', ...STAFF_PERM_COLUMNS];
    const sets = cols.map((c, i) => `${c} = COALESCE($${i + 2}, ${c})`).join(', ');
    const vals = cols.map(c => (typeof fields[c] === 'boolean' ? fields[c] : null));
    await pool.query(`UPDATE staff_users SET ${sets} WHERE id = $1`, [id, ...vals]);
  },

  deleteStaff: async (id) => {
    const { rowCount } = await pool.query('DELETE FROM staff_users WHERE id = $1', [id]);
    return rowCount > 0;
  },

  updateStaffPassword: async (id, passwordHash) => {
    // Bump token_version so existing staff sessions are logged out
    await pool.query(
      'UPDATE staff_users SET password_hash = $1, token_version = token_version + 1 WHERE id = $2',
      [passwordHash, id]
    );
  },

  // Milestones
  getUserVisitCount: async (userId) => {
    const { rows } = await pool.query(
      "SELECT COUNT(*)::int AS count FROM bookings b JOIN time_slots ts ON ts.id = b.time_slot_id JOIN session_types st ON st.id = ts.session_type_id WHERE b.user_id = $1 AND b.status = 'confirmed' AND b.checked_in = TRUE AND st.is_custom IS NOT TRUE",
      [userId]
    );
    return rows[0].count;
  },

  getClaimedMilestones: async (userId) => {
    const { rows } = await pool.query(
      'SELECT milestone, achieved_at, promo_code FROM user_milestones WHERE user_id = $1 ORDER BY milestone',
      [userId]
    );
    return rows;
  },

  getMilestoneByCode: async (code) => {
    const { rows } = await pool.query(
      'SELECT * FROM user_milestones WHERE promo_code = $1 AND redeemed_at IS NULL',
      [code]
    );
    return rows[0] || null;
  },

  // Atomair: alleen de eerste inwisseling slaagt; retourneert of dat lukte.
  redeemMilestoneCode: async (id) => {
    const { rows } = await pool.query(
      'UPDATE user_milestones SET redeemed_at = NOW() WHERE id = $1 AND redeemed_at IS NULL RETURNING id',
      [id]
    );
    return !!rows[0];
  },

  claimMilestone: async (userId, milestone, promoCode) => {
    const { rows } = await pool.query(
      'INSERT INTO user_milestones (user_id, milestone, promo_code) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING *',
      [userId, milestone, promoCode]
    );
    return rows[0] || null;
  },

  getUserMilestoneStats: async (userId) => {
    const { rows } = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'confirmed' AND checked_in = TRUE)::int AS total_visits,
        COUNT(*) FILTER (WHERE status = 'confirmed')::int AS total_bookings
      FROM bookings WHERE user_id = $1
    `, [userId]);
    return rows[0];
  },

  // ── Gift cards ──────────────────────────────────────────────────────────────
  createGiftCard: async ({ code, initial_amount_cents, purchaser_name, purchaser_email, recipient_name, recipient_email, message, status }) => {
    const expires_at = new Date();
    expires_at.setFullYear(expires_at.getFullYear() + 1);
    const { rows } = await pool.query(
      `INSERT INTO gift_cards
         (code, initial_amount_cents, remaining_amount_cents, purchaser_name, purchaser_email,
          recipient_name, recipient_email, message, status, expires_at)
       VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [code, initial_amount_cents, purchaser_name, purchaser_email, recipient_name, recipient_email, message || null, status || 'pending', expires_at]
    );
    return rows[0];
  },

  getGiftCardByCode: async (code) => {
    const { rows } = await pool.query(
      `SELECT * FROM gift_cards WHERE UPPER(code) = UPPER($1)`, [code]
    );
    return rows[0] || null;
  },

  getGiftCardById: async (id) => {
    const { rows } = await pool.query('SELECT * FROM gift_cards WHERE id = $1', [id]);
    return rows[0] || null;
  },

  // Atomair pending → active: alleen de eerste aanroep (browser-/confirm óf
  // webhook) krijgt de rij terug en mag de e-mails versturen.
  activateGiftCard: async (id, stripe_payment_intent_id) => {
    const { rows } = await pool.query(
      `UPDATE gift_cards SET status = 'active', stripe_payment_intent_id = $2
       WHERE id = $1 AND status = 'pending' RETURNING *`,
      [id, stripe_payment_intent_id]
    );
    return rows[0] || null;
  },

  redeemGiftCard: async (id, amount_cents) => {
    // Saldo dat gereserveerd is op lopende pending boekingen telt niet als
    // beschikbaar - anders kan een directe (gratis-pad) redeem het saldo
    // opeten dat een andere boeking al gereserveerd had.
    const { rows } = await pool.query(
      `UPDATE gift_cards g
       SET remaining_amount_cents = remaining_amount_cents - $2,
           status = CASE WHEN remaining_amount_cents - $2 <= 0 THEN 'depleted' ELSE status END
       WHERE id = $1
         AND remaining_amount_cents - COALESCE((
           SELECT SUM(pending_discount_cents) FROM bookings
           WHERE pending_gift_card_id = g.id AND status = 'pending'
             AND (hold_until IS NULL OR hold_until > NOW())
         ), 0) >= $2
       RETURNING *`,
      [id, amount_cents]
    );
    return rows[0] || null;
  },

  getAllGiftCards: async () => {
    const { rows } = await pool.query(
      `SELECT * FROM gift_cards ORDER BY created_at DESC`
    );
    return rows;
  },
};

module.exports = { initializeDB, getPool, queries };
