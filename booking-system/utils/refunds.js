/**
 * utils/refunds.js
 * Eén plek voor "betaling van een boeking (deels) terugstorten": klant-,
 * admin-, slot- en membership-annuleringen gebruiken allemaal dezelfde regels,
 * zodat een wijziging in de refundlogica niet op vier plekken hoeft.
 */
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

// claimed: de boekingsrij zoals claimBookingCancel die teruggeeft (actuele
// betaalstatus). pct: percentage van het betaalde bedrag (100 = alles).
// Retourneert { refunded, refundedCents, alreadyRefunded, failed, error }.
// Gooit nooit: de aanroeper beslist wat een mislukte refund betekent.
async function refundBookingCharge(claimed, pct = 100) {
  const none = { refunded: false, refundedCents: 0, alreadyRefunded: false, failed: false };
  const intentId = claimed.stripe_payment_intent_id;
  if (!intentId || claimed.stripe_payment_status !== 'succeeded' || !(pct > 0)) return none;
  try {
    // Bij (deels) met credits betaalde boekingen is via Stripe minder dan
    // total_cents betaald (alleen diner, of extra personen + diner), of zelfs
    // niets (oude intent van een afgebroken betaalpoging): refund berekenen
    // over wat er écht is afgerekend.
    let chargedCents = claimed.total_cents;
    if (Number(claimed.credits_used) > 0) {
      const intent = await stripe.paymentIntents.retrieve(intentId);
      chargedCents = intent.amount_received || 0;
    }
    // Al eerder teruggestort (handmatig of bij een deelannulering) en het deel
    // dat SOKI bij een deelannulering hield, telt niet meer mee
    const partialKept = Number(claimed.partial_kept_cents) || 0;
    chargedCents -= (Number(claimed.refunded_cents) || 0) + partialKept;
    if (!(chargedCents > 0)) return none;
    const refundedCents = pct === 100 ? chargedCents : Math.floor(chargedCents * pct / 100);
    const args = { payment_intent: intentId };
    // Alleen bij een deelrefund een bedrag meegeven; zonder bedrag stort Stripe
    // de hele (resterende) betaling terug - ook het deel dat SOKI hield
    if (pct !== 100 || partialKept > 0) args.amount = refundedCents;
    await stripe.refunds.create(args);
    return { ...none, refunded: true, refundedCents };
  } catch (err) {
    if (err.code === 'charge_already_refunded') return { ...none, alreadyRefunded: true };
    console.error(`Stripe refund failed for booking #${claimed.id}:`, err.message);
    return { ...none, failed: true, error: err };
  }
}

// Onbetaalde boeking geannuleerd: de open betaalintentie sluiten zodat er niet
// alsnog betaald wordt. Lukt het niet (al betaald of verlopen), dan vangt de
// webhook een late betaling op met een refund.
async function cancelOpenIntent(claimed) {
  const intentId = claimed.stripe_payment_intent_id;
  const status   = claimed.stripe_payment_status;
  if (!intentId || status === 'succeeded' || status === 'processing') return;
  try { await stripe.paymentIntents.cancel(intentId); } catch (e) { /* zie boven */ }
}

// Betaling die binnenkomt op een al geannuleerde boeking (SEPA/iDEAL die nog
// 'processing' was): terugbetalen volgens het percentage dat bij de annulering
// gold. Binnen 24u geannuleerd (0%) of door de admin zonder refund geannuleerd:
// geld blijft bij SOKI, precies zoals bij een normale betaling het geval was.
async function refundLatePayment(booking, intent) {
  const pct = booking.cancel_refund_pct === null || booking.cancel_refund_pct === undefined ? 100 : Number(booking.cancel_refund_pct);
  const received = intent.amount_received || intent.amount || 0;
  if (!(pct > 0) || !(received > 0)) {
    console.log(`Booking #${booking.id}: late betaling op geannuleerde boeking, refundpercentage ${pct}% - geen refund`);
    await recordKeptRevenue(booking.id, intent.id);
    return { refunded: false, refundedCents: 0 };
  }
  const refundedCents = pct >= 100 ? received : Math.floor(received * pct / 100);
  const args = { payment_intent: intent.id };
  if (pct < 100) args.amount = refundedCents;
  try {
    await stripe.refunds.create(args);
    console.log(`✓ Booking #${booking.id}: late betaling terugbetaald (${pct}%, ${refundedCents} cents)`);
    if (pct < 100) await recordKeptRevenue(booking.id, intent.id);
    return { refunded: true, refundedCents };
  } catch (err) {
    if (err.code === 'charge_already_refunded') return { refunded: false, refundedCents: 0 };
    console.error(`Late-payment refund failed for booking #${booking.id}:`, err.message);
    return { refunded: false, refundedCents: 0, failed: true };
  }
}

// Na een annulering zonder (volledige) refund het bedrag dat SOKI houdt als
// omzet vastleggen (bookings.kept_cents): geannuleerde boekingen vallen verder
// buiten alle omzetcijfers. Rekent vanuit de charge zelf, dus eerdere
// handmatige deelrefunds tellen vanzelf mee. Non-fataal.
async function recordKeptRevenue(bookingId, intentId) {
  if (!intentId || !String(intentId).startsWith('pi_')) return;
  try {
    const intent = await stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] });
    const charge = intent.latest_charge;
    if (intent.status !== 'succeeded' || !charge || typeof charge !== 'object') return;
    const kept = Math.max(0, charge.amount - charge.amount_refunded);
    const { getPool } = require('../db/database');
    await getPool().query('UPDATE bookings SET kept_cents = $2 WHERE id = $1', [bookingId, kept]);
  } catch (err) {
    console.error(`Kept revenue for booking #${bookingId} not recorded:`, err.message);
  }
}

module.exports = { refundBookingCharge, cancelOpenIntent, refundLatePayment, recordKeptRevenue };
