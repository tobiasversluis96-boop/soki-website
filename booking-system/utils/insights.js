/**
 * utils/insights.js
 * Stuurcijfers voor het dashboard (GET /api/admin/analytics/insights):
 * terugkeer van nieuwe gasten, gezondheid van memberships, omzetmix, vraag op
 * de wachtlijst, boekingshorizon, check-ins, cadeaubonsaldo en kortingscodes.
 *
 * Een "bezoek" is overal hetzelfde: een bevestigde boeking voor een
 * saunasessie (geen custom type zoals massage) die al begonnen is, NL-tijd.
 */
const { bookingRevenueSql } = require('./revenue');

const NL_NOW = `(NOW() AT TIME ZONE 'Europe/Amsterdam')`;
const SLOT_START = `(ts.date || ' ' || SUBSTRING(ts.start_time, 1, 5))::timestamp`;
const SAUNA_JOIN = `
  JOIN time_slots ts ON ts.id = b.time_slot_id
  JOIN session_types st ON st.id = ts.session_type_id`;
const IS_SAUNA = `NOT COALESCE(st.is_custom, FALSE)`;

async function cohorts(pool) {
  // Per maand van het eerste bezoek: hoeveel kwamen terug binnen 30/60/90 dagen
  // (een tweede bezoek op een latere dag dan het eerste)
  const { rows } = await pool.query(`
    WITH v AS (
      SELECT b.user_id, ${SLOT_START} AS at
      FROM bookings b ${SAUNA_JOIN}
      WHERE b.status = 'confirmed' AND ${IS_SAUNA} AND ${SLOT_START} <= ${NL_NOW}
    ),
    firsts AS (SELECT user_id, MIN(at) AS first_at FROM v GROUP BY user_id),
    seconds AS (
      SELECT f.user_id, f.first_at,
             (SELECT MIN(v2.at) FROM v v2 WHERE v2.user_id = f.user_id AND v2.at::date > f.first_at::date) AS second_at
      FROM firsts f
      WHERE f.first_at >= DATE_TRUNC('month', ${NL_NOW} - INTERVAL '6 months')
    )
    SELECT TO_CHAR(DATE_TRUNC('month', first_at), 'YYYY-MM') AS month,
           COUNT(*)::int AS new_visitors,
           COUNT(*) FILTER (WHERE second_at <= first_at + INTERVAL '30 days')::int AS back_30,
           COUNT(*) FILTER (WHERE second_at <= first_at + INTERVAL '60 days')::int AS back_60,
           COUNT(*) FILTER (WHERE second_at <= first_at + INTERVAL '90 days')::int AS back_90,
           COUNT(*) FILTER (WHERE second_at IS NOT NULL)::int AS back_ever,
           ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM second_at - first_at) / 86400)
                 FILTER (WHERE second_at IS NOT NULL))::int AS median_days_to_second
    FROM seconds
    GROUP BY 1 ORDER BY 1
  `);
  return rows;
}

async function memberships(pool) {
  const [summary, perMonth, lowUse, conversion] = await Promise.all([
    pool.query(`
      SELECT COUNT(*) FILTER (WHERE status = 'active')::int AS active,
             COUNT(*) FILTER (WHERE status = 'past_due')::int AS past_due,
             COUNT(*) FILTER (WHERE status = 'active' AND cancel_at_period_end)::int AS cancelling,
             COUNT(*) FILTER (WHERE paused_at IS NOT NULL AND status <> 'expired')::int AS paused
      FROM subscriptions`),
    // Nieuw en gestopt per maand (6 maanden)
    pool.query(`
      WITH months AS (
        SELECT generate_series(DATE_TRUNC('month', ${NL_NOW} - INTERVAL '5 months'), DATE_TRUNC('month', ${NL_NOW}), INTERVAL '1 month') AS m
      )
      SELECT TO_CHAR(m, 'YYYY-MM') AS month,
             (SELECT COUNT(*)::int FROM subscriptions s
               WHERE DATE_TRUNC('month', s.created_at AT TIME ZONE 'Europe/Amsterdam') = m
                 AND NOT COALESCE(s.awaiting_first_payment, FALSE)) AS started,
             (SELECT COUNT(*)::int FROM subscriptions s
               WHERE s.status = 'expired'
                 AND DATE_TRUNC('month', COALESCE(s.ends_at, s.current_period_end) AT TIME ZONE 'Europe/Amsterdam') = m) AS ended
      FROM months ORDER BY m`),
    // Leden met credits die na meer dan de helft van hun periode nog minder
    // dan de helft gebruikten: grootste kans op opzeggen
    pool.query(`
      SELECT s.id, u.name, u.email, p.name AS plan_name, p.credits_per_month,
             s.credits_remaining::float AS credits_remaining,
             ROUND(100 * EXTRACT(EPOCH FROM NOW() - s.period_started_at)
                   / NULLIF(EXTRACT(EPOCH FROM s.credits_reset_at - s.period_started_at), 0))::int AS period_pct,
             (SELECT MAX(${SLOT_START}) FROM bookings b ${SAUNA_JOIN}
               WHERE b.user_id = s.user_id AND b.status = 'confirmed' AND ${SLOT_START} <= ${NL_NOW}) AS last_visit
      FROM subscriptions s
      JOIN users u ON u.id = s.user_id
      JOIN subscription_plans p ON p.id = s.plan_id
      WHERE s.status = 'active' AND p.credits_per_month IS NOT NULL
        AND s.period_started_at IS NOT NULL AND s.credits_reset_at > s.period_started_at
        AND NOW() - s.period_started_at > (s.credits_reset_at - s.period_started_at) / 2
        AND s.credits_remaining > p.credits_per_month / 2.0
      ORDER BY s.credits_remaining DESC, u.name
      LIMIT 25`),
    // Nieuwe leden die eerst losse bezoeken deden (conversie) vs. direct lid
    pool.query(`
      SELECT COUNT(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM bookings b ${SAUNA_JOIN}
               WHERE b.user_id = s.user_id AND b.status = 'confirmed' AND b.subscription_id IS NULL
                 AND b.credits_used = 0 AND ${IS_SAUNA}
                 AND ${SLOT_START} < (s.created_at AT TIME ZONE 'Europe/Amsterdam')))::int AS from_visitors,
             COUNT(*)::int AS total
      FROM subscriptions s
      WHERE s.created_at >= NOW() - INTERVAL '6 months' AND NOT COALESCE(s.awaiting_first_payment, FALSE)`),
  ]);
  return {
    summary: summary.rows[0],
    perMonth: perMonth.rows,
    lowUse: lowUse.rows,
    conversion: conversion.rows[0],
  };
}

// Membershipfacturen die al dagen openstaan (SEPA-incasso loopt nog of is
// mislukt). Live uit Stripe: die status staat niet in onze database.
async function openInvoices(pool) {
  try {
    const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
    const { invoiceSubscriptionId } = require('./stripe-compat');
    const list = await stripe.invoices.list({ status: 'open', limit: 100 });
    const out = [];
    for (const inv of list.data) {
      const subId = invoiceSubscriptionId(inv);
      if (!subId) continue;
      const days = Math.floor((Date.now() / 1000 - inv.created) / 86400);
      const { rows } = await pool.query(
        `SELECT u.name, u.email, s.status FROM subscriptions s JOIN users u ON u.id = s.user_id WHERE s.stripe_subscription_id = $1`, [subId]);
      out.push({
        name: rows[0] ? rows[0].name : (inv.customer_name || inv.customer_email || 'onbekend'),
        email: rows[0] ? rows[0].email : inv.customer_email,
        status: rows[0] ? rows[0].status : null,
        amount_cents: inv.amount_due,
        days_open: days,
        attempts: inv.attempt_count || 0,
      });
    }
    return out.sort((a, b) => b.days_open - a.days_open);
  } catch (e) {
    console.error('Open facturen ophalen mislukt:', e.message);
    return null;
  }
}

// Omzetmix: laatste 30 dagen tegenover de 30 dagen daarvoor
async function revenueMix(pool) {
  const kantinePart = `(CASE WHEN b.status = 'confirmed' AND b.stripe_payment_intent_id IS NOT NULL
                               AND NOT b.kantine_refunded THEN COALESCE(b.kantine_addon_cents, 0) ELSE 0 END)`;
  const { rows } = await pool.query(`
    WITH periods AS (
      SELECT 'current' AS p, (${NL_NOW})::date - 29 AS d0, (${NL_NOW})::date AS d1
      UNION ALL
      SELECT 'previous', (${NL_NOW})::date - 59, (${NL_NOW})::date - 30
    )
    SELECT pr.p,
      (SELECT COALESCE(SUM(${bookingRevenueSql('b')} - ${kantinePart}), 0)::int FROM bookings b ${SAUNA_JOIN}
        WHERE b.status IN ('confirmed', 'cancelled') AND ${IS_SAUNA} AND ts.date::date BETWEEN pr.d0 AND pr.d1) AS tickets,
      (SELECT COALESCE(SUM(${kantinePart}), 0)::int FROM bookings b ${SAUNA_JOIN}
        WHERE b.status = 'confirmed' AND ts.date::date BETWEEN pr.d0 AND pr.d1) AS kantine,
      (SELECT COALESCE(SUM(${bookingRevenueSql('b')}), 0)::int FROM bookings b ${SAUNA_JOIN}
        WHERE b.status IN ('confirmed', 'cancelled') AND NOT ${IS_SAUNA} AND ts.date::date BETWEEN pr.d0 AND pr.d1) AS custom,
      (SELECT COALESCE(SUM(m.amount_cents - m.refunded_cents), 0)::int FROM membership_payments m
        WHERE (m.paid_at AT TIME ZONE 'Europe/Amsterdam')::date BETWEEN pr.d0 AND pr.d1) AS memberships,
      (SELECT COALESCE(SUM(pp.price_cents), 0)::int FROM punch_passes pp
        WHERE pp.stripe_payment_intent_id IS NOT NULL AND pp.refunded_at IS NULL
          AND (pp.created_at AT TIME ZONE 'Europe/Amsterdam')::date BETWEEN pr.d0 AND pr.d1) AS punch_passes,
      (SELECT COALESCE(SUM(g.initial_amount_cents), 0)::int FROM gift_cards g
        WHERE g.stripe_payment_intent_id IS NOT NULL AND g.refunded_at IS NULL
          AND (g.created_at AT TIME ZONE 'Europe/Amsterdam')::date BETWEEN pr.d0 AND pr.d1) AS gift_cards,
      (SELECT COALESCE(SUM(b.group_size), 0)::int FROM bookings b ${SAUNA_JOIN}
        WHERE b.status = 'confirmed' AND ${IS_SAUNA} AND ts.date::date BETWEEN pr.d0 AND pr.d1
          AND ${SLOT_START} <= ${NL_NOW}) AS visitors
    FROM periods pr
  `);
  const byP = Object.fromEntries(rows.map(r => [r.p, r]));
  return { current: byP.current, previous: byP.previous };
}

// Wachtlijstvraag: per weekdag en starttijd (90 dagen terug t/m komende 30)
async function waitlistDemand(pool) {
  const { rows } = await pool.query(`
    SELECT EXTRACT(ISODOW FROM ts.date::date)::int AS dow,
           SUBSTRING(ts.start_time, 1, 5) AS start_time,
           st.name AS session_name,
           COUNT(DISTINCT ts.id)::int AS slots,
           COALESCE(SUM(w.group_size), 0)::int AS people
    FROM waitlist w
    JOIN time_slots ts ON ts.id = w.time_slot_id
    JOIN session_types st ON st.id = ts.session_type_id
    WHERE ts.date::date BETWEEN (${NL_NOW})::date - 90 AND (${NL_NOW})::date + 30
    GROUP BY 1, 2, 3
    ORDER BY people DESC
    LIMIT 10
  `);
  return rows;
}

// Hoe ver vooruit er geboekt wordt (bevestigde saunaboekingen, 90 dagen)
async function leadTime(pool) {
  const { rows } = await pool.query(`
    WITH x AS (
      SELECT b.group_size, GREATEST(0, EXTRACT(EPOCH FROM ${SLOT_START} - (b.created_at AT TIME ZONE 'Europe/Amsterdam')) / 3600) AS h
      FROM bookings b ${SAUNA_JOIN}
      WHERE b.status = 'confirmed' AND ${IS_SAUNA}
        AND ts.date::date BETWEEN (${NL_NOW})::date - 90 AND (${NL_NOW})::date
    )
    SELECT
      COALESCE(SUM(group_size) FILTER (WHERE h < 24), 0)::int AS lt_1d,
      COALESCE(SUM(group_size) FILTER (WHERE h >= 24 AND h < 72), 0)::int AS d1_3,
      COALESCE(SUM(group_size) FILTER (WHERE h >= 72 AND h < 168), 0)::int AS d3_7,
      COALESCE(SUM(group_size) FILTER (WHERE h >= 168 AND h < 336), 0)::int AS w1_2,
      COALESCE(SUM(group_size) FILTER (WHERE h >= 336), 0)::int AS gt_2w,
      ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY h))::int AS median_hours
    FROM x
  `);
  return rows[0];
}

// Check-ins per week (8 weken): geboekte personen vs. ingecheckte boekingen
async function checkins(pool) {
  const { rows } = await pool.query(`
    SELECT TO_CHAR(ts.date::date, 'IYYY-"W"IW') AS week,
           COALESCE(SUM(b.group_size), 0)::int AS booked,
           COALESCE(SUM(b.group_size) FILTER (WHERE b.checked_in), 0)::int AS checked_in
    FROM bookings b ${SAUNA_JOIN}
    WHERE b.status = 'confirmed' AND ${IS_SAUNA}
      AND ts.date::date >= DATE_TRUNC('week', (${NL_NOW})::date - 49)::date
      AND ${SLOT_START} <= ${NL_NOW}
    GROUP BY 1 ORDER BY 1
  `);
  return rows;
}

async function giftCards(pool) {
  const { rows } = await pool.query(`
    SELECT
      COALESCE(SUM(remaining_amount_cents) FILTER (WHERE status = 'active' AND expires_at > NOW()), 0)::int AS outstanding_cents,
      COUNT(*) FILTER (WHERE status = 'active' AND expires_at > NOW() AND remaining_amount_cents > 0)::int AS outstanding_count,
      COALESCE(SUM(remaining_amount_cents) FILTER (WHERE status = 'active' AND expires_at > NOW() AND expires_at < NOW() + INTERVAL '60 days'), 0)::int AS expiring_60d_cents,
      COALESCE(SUM(initial_amount_cents) FILTER (WHERE created_at > NOW() - INTERVAL '12 months'), 0)::int AS sold_12m_cents,
      COALESCE(SUM(initial_amount_cents - remaining_amount_cents) FILTER (WHERE created_at > NOW() - INTERVAL '12 months'), 0)::int AS redeemed_12m_cents
    FROM gift_cards
    WHERE stripe_payment_intent_id IS NOT NULL AND refunded_at IS NULL AND status <> 'pending'
  `);
  return rows[0];
}

// Kortingscodes: gebruik, omzet van die boekingen en hoeveel nieuwe klanten
async function discountCodes(pool) {
  const { rows } = await pool.query(`
    SELECT dc.code, dc.is_active,
           COUNT(u.id)::int AS uses,
           COALESCE(SUM(CASE WHEN b.id IS NOT NULL THEN ${bookingRevenueSql('b')} ELSE 0 END), 0)::int AS revenue_cents,
           COUNT(u.id) FILTER (WHERE b.id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM bookings b0
             WHERE b0.user_id = b.user_id AND b0.status = 'confirmed' AND b0.created_at < b.created_at))::int AS new_customers
    FROM discount_codes dc
    LEFT JOIN discount_code_uses u ON u.code_id = dc.id
    LEFT JOIN bookings b ON b.id = u.booking_id
    GROUP BY dc.id, dc.code, dc.is_active
    HAVING COUNT(u.id) > 0
    ORDER BY uses DESC
    LIMIT 15
  `);
  return rows;
}

async function getInsights(pool) {
  const [c, m, open, mix, wl, lead, ci, gc, dc] = await Promise.all([
    cohorts(pool), memberships(pool), openInvoices(pool), revenueMix(pool),
    waitlistDemand(pool), leadTime(pool), checkins(pool), giftCards(pool), discountCodes(pool),
  ]);
  return {
    cohorts: c, memberships: m, openInvoices: open, revenueMix: mix,
    waitlistDemand: wl, leadTime: lead, checkins: ci, giftCards: gc, discountCodes: dc,
  };
}

module.exports = { getInsights };
