/**
 * utils/membership-revenue.js
 * Membership-betalingen (Stripe-facturen) vastleggen in membership_payments,
 * zodat ze meetellen in de omzetcijfers en MRR op de echte bedragen rekent
 * (bestaande leden betalen vaak nog een oudere prijs dan het huidige plan).
 * Bedragen zijn incl. btw, net als de rest van de omzet in het admin panel.
 */
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { invoiceSubscriptionId } = require('./stripe-compat');

const pick = v => (typeof v === 'string' ? v : (v && v.id) || null);

// Betaalintentie van een factuur, in oud en nieuw (basil) API-formaat
function invoicePaymentIntent(invoice) {
  const direct = pick(invoice.payment_intent);
  if (direct) return direct;
  const payments = (invoice.payments && invoice.payments.data) || [];
  for (const p of payments) {
    const pi = p.payment && pick(p.payment.payment_intent);
    if (pi) return pi;
  }
  return null;
}

// Idempotent: dezelfde factuur twee keer (webhook-retry, backfill) telt één keer
async function recordMembershipPayment(pool, invoice) {
  const stripeSubId = invoiceSubscriptionId(invoice);
  const amount = Number(invoice.amount_paid) || 0;
  if (!stripeSubId || !(amount > 0) || !invoice.id) return false;
  const paidAt = Number(invoice.status_transitions && invoice.status_transitions.paid_at) || Number(invoice.created);
  const { rowCount } = await pool.query(`
    INSERT INTO membership_payments (stripe_invoice_id, stripe_subscription_id, subscription_id, stripe_payment_intent_id, amount_cents, billing_reason, paid_at)
    VALUES ($1, $2, (SELECT id FROM subscriptions WHERE stripe_subscription_id = $2), $3, $4, $5, to_timestamp($6))
    ON CONFLICT (stripe_invoice_id) DO NOTHING
  `, [invoice.id, stripeSubId, invoicePaymentIntent(invoice), amount, invoice.billing_reason || null, paidAt]);
  return rowCount > 0;
}

// Terugbetaling van een membershipfactuur (Stripe-dashboard): gaat van de omzet af
async function recordMembershipRefund(pool, paymentIntentId, amountRefunded) {
  if (!paymentIntentId) return;
  await pool.query(
    'UPDATE membership_payments SET refunded_cents = GREATEST(refunded_cents, $2) WHERE stripe_payment_intent_id = $1',
    [paymentIntentId, Number(amountRefunded) || 0]);
}

// Eenmalig bij start: alle al betaalde membershipfacturen uit Stripe ophalen.
// De vlag wordt pas na een geslaagde run gezet, dus een mislukte poging wordt
// bij de volgende start opnieuw gedaan.
async function backfillMembershipPayments(pool) {
  const flag = 'membership_payments_backfill_v1';
  const { rows: done } = await pool.query('SELECT 1 FROM migration_flags WHERE name = $1', [flag]);
  if (done.length) return;
  let added = 0, seen = 0;
  for await (const invoice of stripe.invoices.list({ status: 'paid', limit: 100 })) {
    seen++;
    if (await recordMembershipPayment(pool, invoice)) added++;
  }
  await pool.query('INSERT INTO migration_flags (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [flag]);
  console.log(`✓ Membershipbetalingen ingelezen: ${added} nieuw (${seen} betaalde facturen bekeken)`);
}

module.exports = { recordMembershipPayment, recordMembershipRefund, backfillMembershipPayments };
