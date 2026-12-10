/**
 * utils/revenue.js
 * Eén definitie van "omzet van een boeking" (incl. btw) voor alle cijfers in
 * het admin panel, zodat dashboard, grafieken en prognose niet uit elkaar lopen.
 *
 *  - bevestigd: wat er echt via Stripe is betaald, min handmatige refunds.
 *    Bij credits/membership is dat alleen paid_cents (extra personen, diner);
 *    oudere hybride boekingen zonder paid_cents vallen terug op het diner.
 *  - geannuleerd: wat SOKI hield (deelrefund of no-show), zie kept_cents
 *  - pending of zonder Stripe-betaling (credits, cadeaubon, gratis): 0
 *
 * Gebruik met status IN ('confirmed', 'cancelled') in de WHERE.
 */
function bookingRevenueSql(b = 'b') {
  return `(CASE
    WHEN ${b}.status = 'cancelled' THEN ${b}.kept_cents
    WHEN ${b}.status <> 'confirmed' OR ${b}.stripe_payment_intent_id IS NULL THEN 0
    WHEN ${b}.paid_cents IS NOT NULL THEN ${b}.paid_cents - ${b}.refunded_cents
    WHEN ${b}.credits_used > 0 OR ${b}.subscription_id IS NOT NULL THEN COALESCE(${b}.kantine_addon_cents, 0) - ${b}.refunded_cents
    ELSE ${b}.total_cents - ${b}.refunded_cents
  END)`;
}

module.exports = { bookingRevenueSql };
