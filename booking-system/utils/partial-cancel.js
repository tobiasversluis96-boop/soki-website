/**
 * utils/partial-cancel.js
 * Een deel van de personen van een groepsboeking annuleren (bijv. 1 van de 4
 * haakt af). Zelfde voorwaarden als een volledige annulering: >= 48u 100%,
 * 24-48u 50%, < 24u niets terug. Het Kantine-diner van die personen gaat mee.
 *
 * Waarde per persoon = (sessiedeel / betalende personen) + (diner / alle personen),
 * gerekend over de oorspronkelijke boeking. Bij een creditsboeking dekken de
 * credits de eigen plek; geannuleerde personen zijn dan altijd de extra
 * (betaalde) plekken. Een cadeaubon-deel gaat naar rato terug op de bon.
 *
 * Bijgehouden op de boeking, zodat een latere (volledige) annulering niet
 * dubbel terugbetaalt:
 *   partial_cancelled          - aantal al geannuleerde personen
 *   partial_kept_cents         - Stripe-deel van die personen dat SOKI hield
 *   partial_gift_removed_cents - cadeaubon-deel van die personen (terug of gehouden)
 * Teruggestorte Stripe-bedragen tellen op in refunded_cents (zoals handmatige refunds).
 */

function ownSpotCovered(b) {
  return Number(b.credits_used) > 0 || b.subscription_id != null;
}

// Waarom (deel)annuleren voor personen niet kan, of null
function partialCancelError(b, persons) {
  if (b.status !== 'confirmed')
    return 'Alleen een bevestigde boeking kun je voor een deel annuleren. / Only a confirmed booking can be partly cancelled.';
  if (b.is_buyout || b.is_private)
    return 'Een privé sessie kun je alleen in zijn geheel annuleren. / A private session can only be cancelled as a whole.';
  const size = Number(b.group_size) || 1;
  if (!Number.isInteger(persons) || persons < 1 || persons >= size)
    return `Kies 1 tot ${size - 1} personen, of annuleer de hele boeking. / Choose 1 to ${size - 1} people, or cancel the whole booking.`;
  if (ownSpotCovered(b) && b.paid_cents == null)
    return 'Deze boeking kun je niet voor een deel annuleren. Mail hello@sokisocialsauna.nl, dan regelen we het. / This booking cannot be partly cancelled online - email us and we will sort it out.';
  const charged = chargedCents(b);
  if (charged > 0 && b.stripe_payment_status !== 'succeeded')
    return 'Je betaling is nog in verwerking. Probeer het later opnieuw. / Your payment is still processing, please try again later.';
  return null;
}

// Wat er via Stripe is afgerekend (bij creditsboekingen alleen paid_cents)
function chargedCents(b) {
  if (b.paid_cents != null) return Number(b.paid_cents) || 0;
  if (ownSpotCovered(b)) return 0;
  return b.stripe_payment_intent_id ? (Number(b.total_cents) || 0) : 0;
}

// Bedragen voor `persons` personen bij refundpercentage pct
function computePartialCancel(b, persons, pct) {
  const origPersons     = (Number(b.group_size) || 1) + (Number(b.partial_cancelled) || 0);
  const origPaidPersons = Math.max(1, origPersons - (ownSpotCovered(b) ? 1 : 0));
  const charged   = chargedCents(b);
  const giftLeft  = Number(b.applied_gift_discount_cents) || 0;
  const giftOrig  = giftLeft + (Number(b.partial_gift_removed_cents) || 0);
  const kantine   = Number(b.kantine_addon_cents) || 0;
  const totalOrig = charged + giftOrig;

  const saunaPP   = Math.max(0, totalOrig - kantine) / origPaidPersons;
  const kantinePP = kantine / origPersons;
  const valueN    = Math.round((saunaPP + kantinePP) * persons);

  const stripeLeft = Math.max(0, charged - (Number(b.refunded_cents) || 0) - (Number(b.partial_kept_cents) || 0));
  const stripeValue = Math.min(stripeLeft, totalOrig > 0 ? Math.round(valueN * charged / totalOrig) : 0);
  const giftValue   = Math.min(giftLeft, valueN - stripeValue);

  const stripeRefund = Math.floor(stripeValue * pct / 100);
  const giftRefund   = Math.floor(giftValue * pct / 100);
  return {
    persons,
    pct,
    stripe_refund_cents: stripeRefund,
    stripe_kept_cents:   stripeValue - stripeRefund,
    gift_refund_cents:   giftRefund,
    gift_removed_cents:  giftValue,
    kantine_refund_cents: Math.floor(kantinePP * persons * pct / 100),
    value_cents:         stripeValue + giftValue,
  };
}

module.exports = { partialCancelError, computePartialCancel, chargedCents };
