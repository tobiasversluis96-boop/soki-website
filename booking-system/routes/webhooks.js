/**
 * routes/webhooks.js
 * Stripe webhook handler for subscription lifecycle events.
 */
const express = require('express');
const stripe  = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { queries, getPool } = require('../db/database');
const { subscriptionPeriodEnd, invoiceSubscriptionId } = require('../utils/stripe-compat');

const router = express.Router();

// Periode-einde van een abonnement; staat het niet in de payload, dan via de
// API ophalen (stripe-node gebruikt een vaste API-versie met het veld bovenaan)
async function resolvePeriodEnd(stripeSub) {
  const fromPayload = subscriptionPeriodEnd(stripeSub);
  if (fromPayload || !stripeSub || !stripeSub.id) return fromPayload;
  try {
    return subscriptionPeriodEnd(await stripe.subscriptions.retrieve(stripeSub.id));
  } catch (e) {
    console.error(`Periode-einde van ${stripeSub.id} niet op te halen:`, e.message);
    return null;
  }
}

// Stripe requires raw body for webhook signature verification
router.post('/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig     = req.headers['stripe-signature'];
  const secret  = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  if (secret) {
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, secret);
    } catch (err) {
      console.error('Webhook signature failed:', err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }
  } else if (process.env.NODE_ENV === 'development') {
    // No webhook secret configured -- accept without verification (dev only).
    // Fail closed voor elke andere omgeving: valt NODE_ENV ooit weg in
    // productie, dan mogen ongetekende betaalevents nooit geaccepteerd worden.
    try { event = JSON.parse(req.body); } catch { return res.status(400).send('Invalid JSON'); }
  } else {
    console.error('Webhook rejected: STRIPE_WEBHOOK_SECRET is not configured');
    return res.status(500).send('Webhook not configured');
  }

  try {
    switch (event.type) {

      case 'checkout.session.completed': {
        const session = event.data.object;

        // Walk-in booking payment via QR: confirm booking + clear the hold
        if (session.mode === 'payment' && session.metadata && session.metadata.walkin === '1') {
          const bookingId = parseInt(session.metadata.booking_id);
          if (bookingId && session.payment_status === 'paid') {
            const confirmed = await queries.confirmWalkinBooking(bookingId, session.payment_intent);
            if (!confirmed) {
              // Boeking was al verlopen/geannuleerd toen de betaling binnenkwam:
              // niet heractiveren (plek kan opnieuw verkocht zijn) maar terugbetalen.
              console.error(`Walk-in booking #${bookingId}: late betaling op niet-pending boeking - refund gestart`);
              if (session.payment_intent) {
                try { await stripe.refunds.create({ payment_intent: session.payment_intent }); }
                catch (e) { console.error('Walk-in late-payment refund failed:', e.message); }
              }
              break;
            }
            console.log(`✓ Walk-in booking #${bookingId} confirmed via QR checkout`);
            try {
              const fullBooking = await queries.getBookingById(bookingId);
              if (fullBooking && await queries.claimConfirmationSend(bookingId)) {
                try {
                  const { sendBookingConfirmation } = require('../utils/email');
                  await sendBookingConfirmation(fullBooking);
                } catch (e) {
                  await queries.unclaimConfirmationSend(bookingId).catch(() => {});
                  throw e;
                }
              }
            } catch (e) {
              console.error('Walk-in confirmation email failed (non-fatal):', e.message);
            }
          }
          break;
        }

        // Punch pass (strippenkaart) purchase: create the pass once payment is in
        if (session.mode === 'payment' && session.metadata && session.metadata.type === 'punch_pass') {
          if (session.payment_status !== 'paid') break;
          const ppUserId = parseInt(session.metadata.user_id);
          const credits  = parseFloat(session.metadata.credits);
          const priceCents = parseInt(session.metadata.price_cents);
          if (!ppUserId || !(credits > 0)) break;

          // Idempotent: UNIQUE op stripe_payment_intent_id, ON CONFLICT DO NOTHING
          const pass = await queries.createPunchPass(ppUserId, {
            bundle_name: session.metadata.bundle_name || 'Punch Pass',
            credits,
            price_cents: priceCents || 0,
          }, session.payment_intent);

          if (pass) {
            console.log(`✓ Punch pass created for user ${ppUserId} (${credits} credits)`);
            if (session.metadata.discount_code_id) {
              try {
                await queries.redeemDiscountCode(parseInt(session.metadata.discount_code_id), ppUserId, { punchPassId: pass.id });
              } catch (e) { console.error('Discount code redeem failed (non-fatal):', e.message); }
            }
            try {
              const user = await queries.getUserById(ppUserId);
              if (user) {
                const { sendPunchPassEmail } = require('../utils/email');
                await sendPunchPassEmail({
                  customer_name:  user.name,
                  customer_email: user.email,
                  bundle_name:    pass.bundle_name,
                  credits:        Number(pass.credits),
                  price_cents:    pass.price_cents,
                  expires_at:     pass.expires_at,
                });
              }
            } catch (e) {
              console.error('Punch pass email failed (non-fatal):', e.message);
            }
          }
          break;
        }

        if (session.mode !== 'subscription') break;

        const userId = parseInt(session.metadata.user_id);
        const planId = parseInt(session.metadata.plan_id);
        const stripeSubId    = session.subscription;
        const stripeCustomer = session.customer;

        // Fetch the subscription to get period_end
        const stripeSub = await stripe.subscriptions.retrieve(stripeSubId);
        const periodEnd = await resolvePeriodEnd(stripeSub);

        const plans = await queries.getSubscriptionPlans();
        const plan  = plans.find(p => p.id === planId);
        if (!plan) break;

        // Pas boekrecht zodra de eerste betaling echt binnen is: bij SEPA staat
        // de Checkout op 'unpaid' tot de incasso slaagt (invoice.payment_succeeded
        // zet het membership dan op 'active').
        const initialStatus = session.payment_status === 'paid' && stripeSub.status === 'active' ? 'active' : 'past_due';
        const createdSub = await queries.createSubscription(
          userId, planId, stripeSubId, stripeCustomer,
          plan.credits_per_month, periodEnd, initialStatus
        );
        if (!createdSub) {
          // Gebruiker had al een lopend abonnement (twee Checkout-tabs): het
          // dubbele Stripe-abonnement direct opzeggen en de eerste incasso
          // terugbetalen - anders blijft een onzichtbaar abonnement eeuwig
          // maandelijks afschrijven zonder dat de klant het kan opzeggen.
          console.error(`User ${userId} had al een actief abonnement - duplicaat ${stripeSubId} wordt opgezegd en terugbetaald`);
          try {
            await stripe.subscriptions.cancel(stripeSubId);
            const invoiceId = typeof stripeSub.latest_invoice === 'string'
              ? stripeSub.latest_invoice
              : stripeSub.latest_invoice && stripeSub.latest_invoice.id;
            if (invoiceId) {
              const invoice = await stripe.invoices.retrieve(invoiceId);
              const piId = typeof invoice.payment_intent === 'string'
                ? invoice.payment_intent
                : invoice.payment_intent && invoice.payment_intent.id;
              if (piId) await stripe.refunds.create({ payment_intent: piId });
            }
          } catch (e) {
            console.error('Opzeggen/terugbetalen van dubbel abonnement mislukt - handmatig oplossen:', e.message);
          }
          break;
        }
        console.log(`✓ Subscription created for user ${userId}`);

        try {
          const user = await queries.getUserById(userId);
          if (user) {
            const { sendMemberWelcomeEmail } = require('../utils/email');
            await sendMemberWelcomeEmail({
              customer_name:     user.name,
              customer_email:    user.email,
              plan_name:         plan.name,
              credits_per_month: plan.credits_per_month,
              price_cents:       plan.price_cents,
            });
          }
        } catch (e) {
          console.error('Member welcome email failed (non-fatal):', e.message);
        }
        break;
      }

      case 'invoice.payment_succeeded': {
        const invoice = event.data.object;
        const stripeSubId = invoiceSubscriptionId(invoice);
        // Membershipomzet vastleggen (idempotent, non-fataal)
        try {
          await require('../utils/membership-revenue').recordMembershipPayment(getPool(), invoice);
        } catch (e) {
          console.error('Membershipbetaling vastleggen mislukt:', e.message);
        }
        if (invoice.billing_reason === 'subscription_create' && stripeSubId) {
          // Eerste (SEPA-)incasso alsnog geslaagd: membership vrijgeven
          const activated = await queries.markSubscriptionActive(stripeSubId);
          if (activated) console.log(`✓ Subscription ${stripeSubId} active na eerste betaling`);
          break;
        }
        if (invoice.billing_reason !== 'subscription_cycle') break;  // Only handle renewals

        const sub = await queries.getSubscriptionByStripeId(stripeSubId);
        if (!sub) break;

        const stripeSub = await stripe.subscriptions.retrieve(stripeSubId);
        const periodEnd = await resolvePeriodEnd(stripeSub);

        const plans = await queries.getSubscriptionPlans();
        const plan  = plans.find(p => p.id === sub.plan_id);
        if (!plan) break;

        // Betaling binnen: membership (weer) actief en credits aanvullen, tenzij
        // dat bij de start van de periode al gebeurd is (customer.subscription.updated)
        await queries.markSubscriptionPaidByStripeId(stripeSubId);
        const renewed = await queries.renewSubscriptionCredits(stripeSubId, plan.credits_per_month, periodEnd);
        console.log(renewed ? `✓ Credits reset for subscription ${stripeSubId}` : `✓ Renewal paid for ${stripeSubId} (credits waren al aangevuld)`);
        break;
      }

      case 'customer.subscription.updated': {
        const stripeSub = event.data.object;
        const periodEnd = await resolvePeriodEnd(stripeSub);

        // If Stripe reports pause_collection, mirror locally as 'paused'.
        // If it's cleared (e.g. auto-resumed at resumes_at), mark resumed.
        if (stripeSub.pause_collection) {
          const local = await queries.getSubscriptionByStripeId(stripeSub.id);
          if (local && local.status !== 'paused') {
            const resumesAt = stripeSub.pause_collection.resumes_at
              ? new Date(stripeSub.pause_collection.resumes_at * 1000)
              : null;
            await queries.markSubscriptionPaused(local.id, resumesAt);
          }
        } else {
          const local = await queries.getSubscriptionByStripeId(stripeSub.id);
          if (local && local.status === 'paused') {
            await queries.markSubscriptionResumedByStripeId(stripeSub.id);
          }
          const status = mapStripeStatus(stripeSub.status);
          // Een minimale-looptijd-opzegging loopt via cancel_at (vaste einddatum)
          // i.p.v. cancel_at_period_end; allebei tellen als "opgezegd".
          await queries.updateSubscriptionFromWebhook(stripeSub.id, status, periodEnd, stripeSub.cancel_at_period_end || !!stripeSub.cancel_at);
          // Nieuwe periode begonnen: credits meteen aanvullen, ook als de
          // (SEPA-)incasso nog loopt. Mislukt die, dan zet Stripe het
          // abonnement op past_due en is boeken met credits geblokkeerd.
          if (status === 'active' && local) {
            const plan = (await queries.getSubscriptionPlans()).find(p => p.id === local.plan_id);
            if (plan) {
              const renewed = await queries.renewSubscriptionCredits(stripeSub.id, plan.credits_per_month, periodEnd);
              if (renewed) console.log(`✓ Credits aangevuld bij start nieuwe periode: ${stripeSub.id}`);
            }
          }
        }
        break;
      }

      // Note: 'payment_intent.succeeded' must be enabled in Stripe Dashboard webhook settings
      case 'payment_intent.succeeded': {
        const intent = event.data.object;

        // Check if this is a waitlist payment
        if (intent.metadata?.type === 'waitlist') {
          await queries.markWaitlistPaid(intent.id);
          console.log(`✓ Waitlist payment confirmed for intent ${intent.id}`);

          try {
            const user = await queries.getUserById(parseInt(intent.metadata.user_id));
            const slot = await queries.getSlotById(parseInt(intent.metadata.slot_id));
            if (user && slot) {
              const { sendWaitlistJoinedEmail } = require('../utils/email');
              await sendWaitlistJoinedEmail({
                customer_name:  user.name,
                customer_email: user.email,
                session_name:   slot.session_name,
                date:           slot.date,
                start_time:     slot.start_time,
                end_time:       slot.end_time,
                group_size:     parseInt(intent.metadata.group_size) || 1,
                total_cents:    intent.amount,
              });
            }
          } catch (e) {
            console.error('Waitlist-joined email failed (non-fatal):', e.message);
          }
          break;
        }

        // Hybride combi-boeking: credits afschrijven + bevestigen (idempotent)
        if (intent.metadata?.type === 'member_combi') {
          const { settleMemberCombi } = require('./payments');
          await settleMemberCombi(intent);
          break;
        }

        // Cadeaubon: activeren + mails versturen. De browser-/confirm kan
        // uitblijven (iDEAL-redirect nooit afgemaakt, SEPA nog 'processing' bij
        // terugkomst) - de webhook is de betrouwbare route, anders blijft de
        // bon na een geslaagde betaling eeuwig op 'pending' staan.
        if (intent.metadata?.gift_card_id) {
          const { activateGiftCardFromIntent } = require('./gift-cards');
          const activated = await activateGiftCardFromIntent(intent);
          if (activated) console.log(`✓ Gift card #${activated.id} geactiveerd via webhook`);
          break;
        }

        // Otherwise confirm regular booking
        let booking = await queries.getBookingByPaymentIntent(intent.id);
        if (!booking && intent.metadata?.booking_id) {
          // De boeking kan intussen een nieuwere intent hebben gekregen (klant
          // opende de betaalstap opnieuw) terwijl deze oudere intent alsnog
          // betaald werd (bv. iDEAL app-naar-app). Zoek de boeking via de
          // metadata; anders is dit geld binnen zonder boeking én zonder refund.
          const byMeta = await queries.getBookingById(parseInt(intent.metadata.booking_id));
          if (byMeta) {
            if (byMeta.stripe_payment_status === 'succeeded' && byMeta.stripe_payment_intent_id !== intent.id) {
              // Al via een andere intent betaald: dit is een dubbele betaling
              console.error(`Booking #${byMeta.id}: tweede geslaagde betaling (${intent.id}) - refund gestart`);
              try { await stripe.refunds.create({ payment_intent: intent.id }); }
              catch (e) { console.error('Double-payment refund failed:', e.message); }
              break;
            }
            // Nieuwere onbetaalde intent annuleren zodat er niet alsnog dubbel betaald wordt
            if (byMeta.stripe_payment_intent_id && byMeta.stripe_payment_intent_id !== intent.id) {
              try { await stripe.paymentIntents.cancel(byMeta.stripe_payment_intent_id); }
              catch (e) { /* kan al verlopen of geannuleerd zijn */ }
            }
            booking = byMeta;
          }
        }
        if (!booking) break;
        if (booking.status === 'cancelled') {
          // Late betaling op een al geannuleerde boeking: niet heractiveren,
          // terugbetalen volgens het refundpercentage van die annulering
          console.error(`Booking #${booking.id}: late betaling op geannuleerde boeking`);
          const { refundLatePayment } = require('../utils/refunds');
          await refundLatePayment(booking, intent);
          break;
        }
        // Redeem attached gift card/milestone (idempotent - safe if /confirm already did)
        await queries.redeemPendingPromo(booking.id);
        if (booking.status !== 'confirmed') {
          await queries.updateBookingPayment(booking.id, intent.id, 'succeeded');
          console.log(`✓ Booking #${booking.id} confirmed via webhook`);
        }
        // Bevestigingsmail als /confirm die (nog) niet heeft gestuurd
        try {
          const fresh = await queries.getBookingById(booking.id);
          if (fresh && fresh.status === 'confirmed' && await queries.claimConfirmationSend(booking.id)) {
            try {
              const { sendBookingConfirmation } = require('../utils/email');
              await sendBookingConfirmation(fresh);
            } catch (e) {
              await queries.unclaimConfirmationSend(booking.id).catch(() => {});
              throw e;
            }
          }
        } catch (e) {
          console.error('Webhook confirmation email failed (non-fatal):', e.message);
        }
        break;
      }

      // Note: 'invoice.payment_failed' must be enabled in Stripe Dashboard webhook settings
      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const stripeSubId = invoiceSubscriptionId(invoice);
        if (!stripeSubId) break;
        // Stripe vuurt dit event bij elke incassopoging - alleen bij de eerste mailen
        if (invoice.attempt_count > 1) break;

        const sub = await queries.getSubscriptionByStripeId(stripeSubId);
        if (!sub) break;

        try {
          const user  = await queries.getUserById(sub.user_id);
          const plans = await queries.getSubscriptionPlans();
          const plan  = plans.find(p => p.id === sub.plan_id);
          if (user) {
            const { sendPaymentFailedEmail } = require('../utils/email');
            await sendPaymentFailedEmail({
              customer_name:  user.name,
              customer_email: user.email,
              plan_name:      plan ? plan.name : 'Membership',
              amount_cents:   invoice.amount_due,
            });
          }
        } catch (e) {
          console.error('Payment-failed email error (non-fatal):', e.message);
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const stripeSub = event.data.object;
        const local = await queries.getSubscriptionByStripeId(stripeSub.id);
        await queries.updateSubscriptionFromWebhook(stripeSub.id, 'expired', new Date(), false);
        console.log(`✓ Subscription expired: ${stripeSub.id}`);
        // Het membership is nu echt voorbij: sessies die er nog op geboekt
        // stonden (na de einddatum) vervallen mee
        if (local) {
          const { cancelMembershipBookingsAfter } = require('./subscriptions');
          const dropped = await cancelMembershipBookingsAfter(local.id, null,
            'Je membership is beëindigd; deze sessie was op je membership geboekt. / Your membership has ended; this session was booked on your membership.');
          if (dropped.length) console.log(`✓ ${dropped.length} membership-boeking(en) geannuleerd na einde ${stripeSub.id}`);
        }
        break;
      }

      // Note: 'charge.refunded' must be enabled in Stripe Dashboard webhook settings
      case 'charge.refunded': {
        const charge = event.data.object;
        if (!charge.payment_intent) break;
        await require('../utils/membership-revenue').recordMembershipRefund(getPool(), charge.payment_intent, charge.amount_refunded);

        // Terugbetaling via het admin panel ("Terugbetalen") is al in de DB
        // vastgelegd vóór de Stripe-call: dat is een bewuste refund zonder
        // annulering. Een refund in het Stripe-dashboard die de boeking laat
        // staan (deelrefund of sessie al geweest) gaat wel van de omzet af.
        const refundedBooking = await queries.getBookingByPaymentIntent(charge.payment_intent);
        const viaAdmin = refundedBooking && Number(refundedBooking.refunded_cents) >= charge.amount_refunded;
        const refundedUpcoming = refundedBooking && require('../utils/nl-time').hoursUntil(refundedBooking.date, refundedBooking.start_time) > 0;
        if (refundedBooking && refundedBooking.status === 'confirmed' && !viaAdmin && (!charge.refunded || !refundedUpcoming)) {
          await queries.syncStripeRefund(refundedBooking.id, charge.amount_refunded);
        }

        // Verder alleen bij een vólledige refund (charge.refunded = true)
        if (!charge.refunded) break;
        const revoked = await queries.revokePunchPassByPaymentIntent(charge.payment_intent);
        if (revoked) console.log(`✓ Punch pass #${revoked.id} ingetrokken na volledige refund (intent ${charge.payment_intent})`);
        const giftRevoked = await queries.revokeGiftCardByPaymentIntent(charge.payment_intent);
        if (giftRevoked) console.log(`✓ Cadeaubon #${giftRevoked.id} ingetrokken na volledige refund`);

        // Handmatige refund van een boeking in het Stripe-dashboard: de boeking
        // mee annuleren, anders blijft de plek bezet zonder dat iemand het ziet.
        // Alleen voor sessies die nog moeten komen: een coulance-refund van
        // een bezochte sessie is geen annulering.
        const booking = viaAdmin ? null : refundedBooking;
        const upcoming = refundedUpcoming;
        if (booking && booking.status !== 'cancelled' && !upcoming) {
          queries.auditLog({ actor_type: 'system', action: 'booking_refunded', target: `booking:${booking.id}`, detail: `refund via Stripe-dashboard (${charge.amount_refunded} cents), sessie al geweest - boeking blijft staan` });
        }
        if (booking && booking.status !== 'cancelled' && upcoming) {
          const claimed = await queries.claimBookingCancel(booking.id);
          if (claimed) {
            let creditsRestored = 0;
            if (Number(claimed.credits_used) > 0) {
              const restored = await queries.restoreCreditsForBooking(claimed);
              if (restored) creditsRestored = Number(claimed.credits_used);
            }
            await queries.restoreGiftCardForBooking(booking.id, 100);
            await queries.releasePromoForBooking(booking.id);
            queries.auditLog({ actor_type: 'system', action: 'booking_cancelled', target: `booking:${booking.id}`, detail: `refund via Stripe-dashboard (${charge.amount_refunded} cents)` });
            try {
              const { sendBookingCancelledEmail } = require('../utils/email');
              await sendBookingCancelledEmail(booking, { refunded: true, refundedCents: charge.amount_refunded, creditsRestored, sessionCancelled: false });
            } catch (e) {
              console.error('Refund-cancel email failed (non-fatal):', e.message);
            }
            const { promoteWaitlist } = require('../utils/waitlist-promote');
            await promoteWaitlist(booking);
            console.log(`✓ Boeking #${booking.id} geannuleerd na volledige refund in Stripe`);
          }
        }
        break;
      }
    }
  } catch (err) {
    // 500 zodat Stripe het event opnieuw aanbiedt; handlers zijn idempotent
    console.error('Webhook handler error:', err.message);
    return res.status(500).json({ error: 'Webhook handler failed' });
  }

  res.json({ received: true });
});

function mapStripeStatus(stripeStatus) {
  const map = { active: 'active', past_due: 'past_due', canceled: 'expired', unpaid: 'past_due', incomplete: 'past_due', trialing: 'active' };
  return map[stripeStatus] || 'expired';
}

module.exports = router;
