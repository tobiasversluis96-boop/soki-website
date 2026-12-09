/**
 * utils/vat.js
 * BTW op membership-facturen: Stripe zet alleen btw op een factuur als er een
 * belastingtarief aan het abonnement hangt. Het tarief (9%, inclusief) staat in
 * Stripe; prijzen blijven dus gelijk, de factuur toont alleen de btw apart.
 */
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

const MEMBERSHIP_TAX_RATE_ID = process.env.STRIPE_TAX_RATE_ID || 'txr_1UkoKXHCJKqTExAcAk2R0YHw';

// Alleen een inclusief tarief gebruiken: een exclusief tarief zou er 9% bovenop
// rekenen en klanten meer laten betalen dan de afgesproken prijs.
let checked = null;
async function membershipTaxRates() {
  if (checked === null) {
    try {
      const rate = await stripe.taxRates.retrieve(MEMBERSHIP_TAX_RATE_ID);
      checked = rate && rate.active && rate.inclusive ? [rate.id] : [];
      if (!checked.length) console.error(`BTW-tarief ${MEMBERSHIP_TAX_RATE_ID} is niet actief of niet inclusief - niet gebruikt`);
    } catch (e) {
      console.error('BTW-tarief ophalen mislukt:', e.message);
      return []; // volgende keer opnieuw proberen
    }
  }
  return checked;
}

// Lopende abonnementen (eenmalig, bij start) het btw-tarief geven, zodat de
// volgende maandfactuur btw toont. Eerdere facturen blijven zoals ze zijn.
async function applyTaxRateToExistingSubscriptions(pool) {
  const flag = 'membership_tax_rate_' + MEMBERSHIP_TAX_RATE_ID;
  const rates = await membershipTaxRates();
  if (!rates.length) return;
  const { rows: claimed } = await pool.query(
    `INSERT INTO migration_flags (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING name`, [flag]);
  if (!claimed.length) return;
  const { rows } = await pool.query(
    `SELECT stripe_subscription_id FROM subscriptions WHERE status <> 'expired' AND stripe_subscription_id IS NOT NULL`);
  let done = 0;
  for (const r of rows) {
    try {
      await stripe.subscriptions.update(r.stripe_subscription_id, { default_tax_rates: rates });
      done++;
    } catch (e) {
      console.error(`BTW-tarief op ${r.stripe_subscription_id} zetten mislukt:`, e.message);
    }
  }
  console.log(`✓ BTW-tarief gezet op ${done}/${rows.length} lopende memberships`);
}

module.exports = { membershipTaxRates, applyTaxRateToExistingSubscriptions };
