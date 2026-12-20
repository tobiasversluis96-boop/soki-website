/**
 * routes/payments.js
 * Stripe payment intent creation and confirmation.
 */

const express = require('express');
const stripe  = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { queries } = require('../db/database');
const { requireAuth } = require('./auth');
const { sendBookingConfirmation } = require('../utils/email');

const router = express.Router();

// POST /api/payments/create-intent
router.post('/create-intent', requireAuth, async (req, res) => {
  const { booking_id } = req.body;
  if (!booking_id) return res.status(400).json({ error: 'booking_id is required' });

  const booking = await queries.getBookingById(booking_id);
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  if (booking.user_id !== req.user.userId)
    return res.status(403).json({ error: 'Access denied' });
  if (booking.status !== 'pending')
    return res.status(400).json({ error: 'Booking is not in pending state' });

  // Hybride creditsboeking: (deel van) de sessie met credits, de rest afrekenen.
  // Credits worden pas afgeschreven zodra de betaling slaagt (settleMemberCombi).
  let amount = booking.total_cents;
  const extraMetadata = {};
  if (req.body.use_credits === true) {
    const { CREDIT_COST } = require('./subscriptions');
    const slot = await queries.getSlotById(booking.time_slot_id);
    if (!slot || slot.is_private || booking.is_buyout)
      return res.status(400).json({ error: 'Deze sessie kan niet met credits worden geboekt.' });
    if (require('../utils/special').noCredits(slot))
      return res.status(400).json({ error: 'Deze sessie valt buiten het membership en de strippenkaart. / This session is not covered by memberships or punch passes.', code: 'SPECIAL_NO_CREDITS' });
    if (booking.is_community_rate)
      return res.status(400).json({ error: 'Een Community Rate-ticket kan niet met credits worden gecombineerd.' });
    if (await queries.hasCreditsBookingForSlot(req.user.userId, booking.time_slot_id))
      return res.status(400).json({ error: 'Je hebt deze sessie al met je membership of strippenkaart geboekt. Credits gelden alleen voor je eigen plek - extra personen boeken via de gewone betaling.' });
    // Alleen een 'active' membership telt (past_due = incasso mislukt)
    const sub    = await queries.getEntitledSubscription(req.user.userId);
    const passes = await queries.getActivePunchPasses(req.user.userId);
    const groupSize  = booking.group_size || 1;
    const perPerson  = (sub && sub.credits_per_month === null) ? 0 : (CREDIT_COST[slot.session_type_id] || 1.5);
    // Credits zijn persoonlijk: ze dekken alleen de eigen plek. Extra personen
    // (en evt. diner) worden via Stripe bijbetaald.
    const subCovers = sub ? (sub.credits_per_month === null || (Number(sub.credits_remaining) || 0) >= perPerson) : false;
    const covered = subCovers || passes.some(p => Number(p.credits_remaining) >= perPerson);
    if (!covered)
      return res.status(400).json({ error: 'Onvoldoende credits voor deze sessie.' });
    // Opgezegd membership: geen sessies ná de einddatum op het membership
    const { membershipEndsAt } = require('./subscriptions');
    const endsAt = subCovers ? membershipEndsAt(sub) : null;
    if (endsAt && require('../utils/nl-time').nlToDate(slot.date, slot.start_time) > endsAt)
      return res.status(400).json({ error: 'Je membership eindigt vóór deze sessie. Boek hem via de gewone betaling. / Your membership ends before this session. Please book it with a regular payment.', code: 'MEMBERSHIP_ENDED' });
    amount = (groupSize - 1) * slot.price_cents + (booking.kantine_addon_cents || 0);
    // Gereserveerde cadeaubon-/promokorting telt ook hier mee: zonder deze
    // aftrek rekent Stripe het volle bedrag af terwijl settleMemberCombi de
    // bon bij het bevestigen alsnog debiteert - dubbel betalen dus.
    const pendingDiscount = booking.pending_discount_cents || 0;
    if (pendingDiscount >= amount && amount > 0)
      return res.status(400).json({ error: 'Je korting dekt het bij te betalen bedrag al volledig. Boek zonder credits, of mail ons - dan regelen we het handmatig.' });
    amount -= pendingDiscount;
    if (!(amount > 0))
      return res.status(400).json({ error: 'Credits betalen kan hier alleen in combinatie met het combi ticket.' });
    extraMetadata.credits_to_use = String(perPerson);
    extraMetadata.type = 'member_combi';
    extraMetadata.user_id = String(req.user.userId);
  }

  // Hergebruik een bestaande intent waar mogelijk: elke nieuwe intent zou de
  // oude overschrijven terwijl die betaalbaar blijft. Een betaling die daarna
  // op de oude intent binnenkomt (bv. iDEAL app-naar-app op mobiel) zou dan
  // nergens meer bij horen: geld binnen, boeking door de cron geannuleerd.
  if (booking.stripe_payment_intent_id && booking.stripe_payment_intent_id.startsWith('pi_')) {
    try {
      const existing = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);
      if (existing.status === 'succeeded' || existing.status === 'processing')
        return res.status(409).json({ error: 'Er loopt al een betaling voor deze boeking. Ververs de pagina of kijk in je account.' });
      const sameShape = existing.amount === amount
        && (existing.metadata?.type || '') === (extraMetadata.type || '');
      if (sameShape && ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(existing.status)) {
        return res.json({
          client_secret:     existing.client_secret,
          payment_intent_id: existing.id,
          amount:            existing.amount,
          publishable_key:   process.env.STRIPE_PUBLISHABLE_KEY,
        });
      }
      // Bedrag of vorm veranderd: oude intent annuleren zodat er nooit twee
      // betaalbare intents voor dezelfde boeking bestaan. Lukt dat niet (net
      // in 'processing' beland), dan geen nieuwe maken.
      try {
        await stripe.paymentIntents.cancel(existing.id);
      } catch (cancelErr) {
        const recheck = await stripe.paymentIntents.retrieve(existing.id);
        if (recheck.status === 'succeeded' || recheck.status === 'processing')
          return res.status(409).json({ error: 'Er loopt al een betaling voor deze boeking. Ververs de pagina of kijk in je account.' });
      }
    } catch (e) {
      // Intent onbekend bij Stripe - gewoon een nieuwe aanmaken
    }
  }

  try {
    const intent = await stripe.paymentIntents.create({
      amount,
      currency: 'eur',
      payment_method_types: ['card', 'ideal', 'sepa_debit', 'bancontact'],
      metadata: {
        booking_id:    String(booking.id),
        customer_name: booking.customer_name,
        session_name:  booking.session_name,
        date:          booking.date,
        ...extraMetadata,
      },
      description: `Soki – ${booking.session_name} op ${booking.date}`,
    });

    await queries.updateBookingPayment(booking.id, intent.id, intent.status);

    res.json({
      client_secret:     intent.client_secret,
      payment_intent_id: intent.id,
      amount:            intent.amount,
      publishable_key:   process.env.STRIPE_PUBLISHABLE_KEY,
    });
  } catch (err) {
    console.error('Stripe error:', err.message);
    res.status(502).json({ error: 'Payment service unavailable' });
  }
});

// Hybride combi-betaling afronden: credits afschrijven + boeking bevestigen.
// Idempotent - wordt door zowel /confirm als de webhook aangeroepen.
async function settleMemberCombi(intent) {
  const bookingId    = parseInt(intent.metadata.booking_id);
  const userId       = parseInt(intent.metadata.user_id);
  const creditsToUse = parseFloat(intent.metadata.credits_to_use) || 0;

  const booking = await queries.getBookingById(bookingId);
  if (!booking) return { ok: false };
  if (booking.status === 'cancelled') {
    // Late betaling op een al geannuleerde boeking: niet heractiveren,
    // terugbetalen volgens het refundpercentage van die annulering
    console.error(`Booking #${bookingId}: late combi-betaling op geannuleerde boeking`);
    const { refundLatePayment } = require('../utils/refunds');
    await refundLatePayment(booking, intent);
    return { ok: false };
  }

  // Unlimited (0 credits): de boeking toch aan het membership koppelen
  let unlimitedSubId = null;
  if (!(creditsToUse > 0)) {
    const sub = await queries.getEntitledSubscription(userId);
    if (sub && sub.credits_per_month === null) unlimitedSubId = sub.id;
  }
  const result = await queries.confirmBookingWithCredits(bookingId, userId, creditsToUse, intent.id, intent.amount_received || intent.amount, unlimitedSubId);
  if (result.insufficient) {
    // Credits verdwenen tussen intent en betaling (zeldzaam): diner terugbetalen + boeking annuleren
    console.error(`Booking #${bookingId}: onvoldoende credits bij combi-settle - refund + annulering`);
    try { await stripe.refunds.create({ payment_intent: intent.id }); }
    catch (e) { console.error('Combi refund failed:', e.message); }
    await queries.cancelBooking(bookingId);
    return { ok: false, insufficient: true };
  }

  await queries.redeemPendingPromo(bookingId);

  try {
    const fresh = await queries.getBookingById(bookingId);
    if (fresh && fresh.status === 'confirmed' && await queries.claimConfirmationSend(bookingId)) {
      try {
        await sendBookingConfirmation(fresh);
      } catch (e) {
        await queries.unclaimConfirmationSend(bookingId).catch(() => {});
        throw e;
      }
    }
  } catch (e) {
    console.error('Combi confirmation email failed (non-fatal):', e.message);
  }
  return { ok: true };
}

// POST /api/payments/confirm
router.post('/confirm', requireAuth, async (req, res) => {
  const { payment_intent_id } = req.body;
  if (!payment_intent_id) return res.status(400).json({ error: 'payment_intent_id is required' });

  try {
    const intent  = await stripe.paymentIntents.retrieve(payment_intent_id);
    const booking = await queries.getBookingByPaymentIntent(payment_intent_id);

    if (!booking) {
      // Wachtlijstbetalingen horen niet bij een boeking: zonder deze afhandeling
      // kreeg de klant na een geslaagde wachtlijstbetaling een foutscherm (404).
      const entry = await queries.getWaitlistEntryByPaymentIntent(payment_intent_id);
      if (entry) {
        if (entry.user_id !== req.user.userId)
          return res.status(403).json({ error: 'Access denied' });
        if (intent.status === 'succeeded' && entry.stripe_payment_status !== 'paid')
          await queries.markWaitlistPaidById(entry.id);
        return res.json({
          status:       intent.status,
          type:         'waitlist',
          confirmed:    intent.status === 'succeeded',
          session_name: entry.session_name,
          date:         entry.date,
          start_time:   entry.start_time,
          end_time:     entry.end_time,
        });
      }
      return res.status(404).json({ error: 'Booking not found' });
    }
    if (booking.user_id !== req.user.userId)
      return res.status(403).json({ error: 'Access denied' });
    if (booking.status === 'cancelled')
      return res.status(400).json({ error: 'Deze boeking is geannuleerd. Neem contact op als je toch betaald hebt.' });

    // Hybride combi-betaling: credits afschrijven i.p.v. de boeking direct te
    // bevestigen (updateBookingPayment zou hem zonder credits bevestigen)
    if (intent.metadata?.type === 'member_combi') {
      if (intent.status === 'succeeded') {
        const settled = await settleMemberCombi(intent);
        if (settled.insufficient)
          return res.status(400).json({ error: 'Onvoldoende credits - je betaling is teruggestort.' });
      } else {
        await queries.updateBookingPayment(booking.id, intent.id, intent.status);
      }
      return res.json({
        status:     intent.status,
        booking_id: booking.id,
        confirmed:  intent.status === 'succeeded',
      });
    }

    await queries.updateBookingPayment(booking.id, intent.id, intent.status);

    if (intent.status === 'succeeded') {
      await queries.redeemPendingPromo(booking.id);
    }

    if (intent.status === 'succeeded' && await queries.claimConfirmationSend(booking.id)) {
      try {
        await sendBookingConfirmation({ ...booking, group_size: booking.group_size });
      } catch (emailErr) {
        console.error('Email failed (non-fatal):', emailErr.message);
        await queries.unclaimConfirmationSend(booking.id).catch(() => {});
      }
    }

    res.json({
      status:     intent.status,
      booking_id: booking.id,
      confirmed:  intent.status === 'succeeded',
    });
  } catch (err) {
    console.error('Stripe confirm error:', err.message);
    res.status(502).json({ error: 'Payment service unavailable' });
  }
});

module.exports = router;
module.exports.settleMemberCombi = settleMemberCombi;
