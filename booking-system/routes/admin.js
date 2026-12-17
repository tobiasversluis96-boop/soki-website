/**
 * routes/admin.js
 * Admin-only routes: auth, bookings management, slot management, analytics.
 */

const express = require('express');
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const stripe  = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { queries } = require('../db/database');
const { sendBookingConfirmation, sendBookingCancelledEmail, sendBookingMovedEmail } = require('../utils/email');
const { promoteWaitlist } = require('../utils/waitlist-promote');
const { refundBookingCharge, cancelOpenIntent, recordKeptRevenue } = require('../utils/refunds');
const { bookingRevenueSql } = require('../utils/revenue');
const { isSpecial, isCustom, noCredits } = require('../utils/special');

const router = express.Router();

// Alle :id-parameters zijn database-id's: iets anders gaf een Postgres-castfout (500)
for (const param of ['id', 'slotId']) {
  router.param(param, (req, res, next, value) => {
    if (!/^\d{1,9}$/.test(String(value))) return res.status(400).json({ error: 'Ongeldig id.' });
    next();
  });
}
const JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_change_me';

// ─── Admin auth middleware ────────────────────────────────────────────────────

async function requireAdmin(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Admin authentication required' });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Invalid or expired admin token' });
  }
  // Geldig staff-token maar geen admin: 403, géén 401 - de frontend logt bij
  // elke 401 automatisch uit, wat medewerkers uit hun sessie gooide
  if (payload.type !== 'admin')
    return res.status(403).json({ error: 'Alleen voor beheerders' });
  try {
    // Revocation check against the DB - bumped token_version kills old tokens
    const currentVersion = await queries.getAdminTokenVersion(payload.adminId);
    if (currentVersion === null || (payload.tv || 0) !== currentVersion)
      return res.status(401).json({ error: 'Session expired - please log in again' });
    req.admin = payload;
    next();
  } catch (err) {
    next(err);
  }
}

// ─── Staff auth middleware ─────────────────────────────────────────────────────

const STAFF_PERM_KEYS = ['revenue','bookings','slots','generate','schedule','scan','customers','messages','walkin','subscriptions','giftcards','discounts'];

function requireStaff(perm) {
  return async function(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Authentication required' });
    let payload;
    try {
      payload = jwt.verify(token, JWT_SECRET);
      if (payload.type !== 'admin' && payload.type !== 'staff') throw new Error('Invalid token type');
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    try {
      if (payload.type === 'admin') {
        const currentVersion = await queries.getAdminTokenVersion(payload.adminId);
        if (currentVersion === null || (payload.tv || 0) !== currentVersion)
          return res.status(401).json({ error: 'Session expired - please log in again' });
        req.admin = payload;
        return next();
      }
      // Staff: read is_active and permissions FRESH from the DB (never trust the
      // token for these) so deactivation and permission changes apply instantly
      const staff = await queries.getStaffById(payload.staffId);
      if (!staff || (payload.tv || 0) !== (staff.token_version || 0))
        return res.status(401).json({ error: 'Session expired - please log in again' });
      if (!staff.is_active) return res.status(403).json({ error: 'Account deactivated' });
      const permissions = STAFF_PERM_KEYS.filter(k => staff['perm_' + k]);
      const needed = perm ? [].concat(perm) : [];
      if (needed.length && !needed.some(p => permissions.includes(p)))
        return res.status(403).json({ error: 'Permission denied' });
      req.staff = { ...payload, is_active: staff.is_active, permissions };
      next();
    } catch (err) {
      next(err);
    }
  };
}

function actorOf(req) {
  if (req.admin) return { actor_type: 'admin', actor_id: req.admin.adminId };
  if (req.staff) return { actor_type: 'staff', actor_id: req.staff.staffId, actor_email: req.staff.email };
  return {};
}

// ─── Admin login ──────────────────────────────────────────────────────────────

router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password)
    return res.status(400).json({ error: 'email and password are required' });

  const admin = await queries.getAdminByEmail(email);
  if (admin) {
    const valid = await bcrypt.compare(password, admin.password_hash);
    if (!valid) {
      queries.auditLog({ actor_type: 'admin', actor_email: email, action: 'login_failed', ip: req.ip });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { adminId: admin.id, type: 'admin', tv: admin.token_version || 0 },
      JWT_SECRET,
      { expiresIn: '12h' }
    );
    queries.auditLog({ actor_type: 'admin', actor_id: admin.id, actor_email: email, action: 'login_success', ip: req.ip });
    return res.json({ token, type: 'admin' });
  }

  const staff = await queries.getStaffByEmail(email);
  if (!staff) {
    queries.auditLog({ actor_email: email, action: 'login_failed', detail: 'unknown admin/staff email', ip: req.ip });
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const valid = await bcrypt.compare(password, staff.password_hash);
  if (!valid) {
    queries.auditLog({ actor_type: 'staff', actor_id: staff.id, actor_email: email, action: 'login_failed', ip: req.ip });
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  if (!staff.is_active) return res.status(403).json({ error: 'Account deactivated' });
  queries.auditLog({ actor_type: 'staff', actor_id: staff.id, actor_email: email, action: 'login_success', ip: req.ip });

  const permissions = STAFF_PERM_KEYS.filter(k => staff['perm_' + k]);
  // is_active/permissions are re-read from the DB on every request (requireStaff);
  // they're kept in the payload only for the frontend's convenience
  const token = jwt.sign(
    { staffId: staff.id, type: 'staff', name: staff.name, email: staff.email, is_active: staff.is_active, permissions, tv: staff.token_version || 0 },
    JWT_SECRET,
    { expiresIn: '12h' }
  );
  res.json({ token, type: 'staff', permissions });
});

// ─── Audit log ────────────────────────────────────────────────────────────────

router.get('/audit-log', requireAdmin, async (req, res) => {
  const rows = await queries.getAuditLog(Math.min(1000, Math.max(1, parseInt(req.query.limit) || 200)));
  res.json(rows);
});

// ─── Bookings ────────────────────────────────────────────────────────────────

router.get('/bookings', requireStaff('bookings'), async (req, res) => {
  const bookings = await queries.getAllBookings(req.query);
  res.json(bookings);
});

// ─── CSV export ──────────────────────────────────────────────────────────────

// Quote every cell and neutralise spreadsheet formula injection: Excel executes
// cells starting with = + - @ (or tab/CR) as formulas, so prefix those with '.
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

router.get('/bookings/export.csv', requireStaff('bookings'), async (req, res) => {
  const bookings = await queries.getAllBookings(req.query);
  queries.auditLog({ ...actorOf(req), action: 'csv_export', target: 'bookings', detail: `${bookings.length} rows`, ip: req.ip });

  const header = 'id,customer_name,customer_email,session_name,date,start_time,end_time,group_size,total_euros,discount_code,status,created_at\n';
  const rows   = bookings.map(b => [
    b.id,
    b.customer_name,
    b.customer_email,
    b.session_name,
    // pg DATE = local midnight; toISOString would shift a day back in UTC
    b.date instanceof Date
      ? `${b.date.getFullYear()}-${String(b.date.getMonth() + 1).padStart(2, '0')}-${String(b.date.getDate()).padStart(2, '0')}`
      : b.date,
    b.start_time,
    b.end_time,
    b.group_size,
    (b.total_cents / 100).toFixed(2),
    b.discount_code || '',
    b.status === 'cancelled' && b.cancel_reason === 'unpaid' ? 'niet_afgerond' : b.status,
    b.created_at instanceof Date ? b.created_at.toISOString() : b.created_at,
  ].map(csvCell).join(',')).join('\n');

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="soki-bookings.csv"');
  res.send(header + rows);
});

router.get('/bookings/:id', requireAdmin, async (req, res) => {
  const booking = await queries.getBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  res.json(booking);
});

// POST /api/admin/bookings/:id/refund - (deel)terugbetaling zonder annuleren,
// bijv. als de sessie al geweest is. Body: { mode: 'kantine'|'full'|'amount',
// amount_cents, remove_kantine }. Stort terug via Stripe en legt het bedrag
// vast, zodat omzet en Kantine-aantallen kloppen.
router.post('/bookings/:id/refund', requireAdmin, async (req, res) => {
  const booking = await queries.getBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Boeking niet gevonden.' });
  if (booking.status !== 'confirmed')
    return res.status(400).json({ error: 'Alleen bevestigde boekingen kunnen hier worden terugbetaald. Een geannuleerde boeking is al via de annulering afgehandeld.' });
  if (!booking.stripe_payment_intent_id || booking.stripe_payment_status !== 'succeeded')
    return res.status(400).json({ error: 'Deze boeking is niet via Stripe betaald, er valt niets terug te storten.' });

  const mode = String(req.body.mode || '');
  const kantineCents = Number(booking.kantine_addon_cents) || 0;
  let refundable, chargeAmount;
  try {
    const intent = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id, { expand: ['latest_charge'] });
    const charge = intent.latest_charge;
    chargeAmount = charge && typeof charge === 'object' ? charge.amount : 0;
    refundable = chargeAmount ? Math.min(chargeAmount - charge.amount_refunded, chargeAmount - (Number(booking.refunded_cents) || 0)) : 0;
  } catch (e) {
    return res.status(502).json({ error: 'Kon de betaling niet ophalen bij Stripe: ' + e.message });
  }
  if (!(refundable > 0)) return res.status(400).json({ error: 'Deze betaling is al volledig terugbetaald.' });

  let amount, removeKantine;
  if (mode === 'kantine') {
    if (!(kantineCents > 0)) return res.status(400).json({ error: 'Bij deze boeking is geen Kantine-diner geboekt.' });
    if (booking.kantine_refunded) return res.status(400).json({ error: 'Het Kantine-diner is al terugbetaald.' });
    amount = Math.min(kantineCents, refundable);
    removeKantine = true;
  } else if (mode === 'full') {
    amount = refundable;
    removeKantine = kantineCents > 0;
  } else if (mode === 'amount') {
    amount = Math.round(Number(req.body.amount_cents));
    if (!(amount > 0)) return res.status(400).json({ error: 'Vul een bedrag in.' });
    if (amount > refundable) return res.status(400).json({ error: `Er kan maximaal €${(refundable / 100).toFixed(2)} worden terugbetaald.` });
    removeKantine = req.body.remove_kantine === true && kantineCents > 0;
  } else {
    return res.status(400).json({ error: 'Kies wat je wilt terugbetalen.' });
  }

  // Eerst in de DB claimen, dan pas Stripe: zo ziet de charge.refunded-webhook
  // dat dit een bewuste terugbetaling is (geen annulering) en kan een
  // dubbelklik niet twee keer uitbetalen.
  const saved = await queries.claimManualRefund(booking.id, amount, removeKantine, chargeAmount);
  if (!saved) return res.status(409).json({ error: 'Deze terugbetaling is net al verwerkt. Ververs de pagina.' });
  try {
    await stripe.refunds.create({ payment_intent: booking.stripe_payment_intent_id, amount, metadata: { booking_id: String(booking.id), source: 'admin_manual' } });
  } catch (e) {
    await queries.releaseManualRefund(booking.id, amount, removeKantine && !booking.kantine_refunded);
    return res.status(502).json({ error: 'Terugbetalen via Stripe is mislukt: ' + e.message });
  }
  queries.auditLog({ ...actorOf(req), action: 'booking_refunded', target: `booking:${booking.id}`, detail: `${mode}: ${amount} cents${removeKantine ? ', kantine eraf' : ''}`, ip: req.ip });
  res.json({ ok: true, refunded_cents: amount, total_refunded_cents: saved ? saved.refunded_cents : amount, kantine_removed: removeKantine });
});

// Body: { refund: true|false } - standaard terugbetalen. Met refund:false
// (no-show, annulering binnen 24u) blijft het geld bij SOKI; credits en
// cadeaubonsaldo gaan dan ook niet terug.
router.patch('/bookings/:id/cancel', requireAdmin, async (req, res) => {
  const booking = await queries.getBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  if (booking.status === 'cancelled') return res.status(400).json({ error: 'Booking is already cancelled' });
  const wantRefund = req.body && req.body.refund === false ? false : true;

  // Annulering atomair claimen vóórdat er gerefund wordt: annuleert de klant
  // zelf op hetzelfde moment, dan zouden beide paden refunden en komt de klant
  // boven de 100% uit (deelrefund klant + volledige rest-refund admin). De
  // claim geeft de actuele betaalstatus terug (webhook kan net bevestigd hebben).
  const claimed = await queries.claimBookingCancel(booking.id, wantRefund ? 100 : 0);
  if (!claimed) return res.status(400).json({ error: 'Booking is already cancelled' });
  const payStatus = claimed.stripe_payment_status;

  // Refund (non-fataal: de boeking is al geannuleerd, een mislukte refund
  // wordt aan de admin gemeld), zie utils/refunds.js
  const refund = wantRefund ? await refundBookingCharge(claimed, 100) : { refunded: false, refundedCents: 0, alreadyRefunded: false, failed: false };
  const refunded = refund.refunded, refundFailed = refund.failed, alreadyRefunded = refund.alreadyRefunded, refundedCents = refund.refundedCents;
  await cancelOpenIntent(claimed);
  // Zonder refund (no-show) houdt SOKI het geld: telt mee als omzet
  if (!wantRefund && payStatus === 'succeeded') await recordKeptRevenue(booking.id, claimed.stripe_payment_intent_id);

  let creditsRestored = 0;
  let giftRestored = null;
  if (wantRefund) {
    if (Number(claimed.credits_used) > 0) {
      const restored = await queries.restoreCreditsForBooking(claimed);
      if (restored) creditsRestored = Number(claimed.credits_used);
    }
    giftRestored = await queries.restoreGiftCardForBooking(booking.id, 100);
    if (giftRestored) console.log(`✓ Gift card ${giftRestored.gift_card_id}: ${giftRestored.restored_cents} cents restored (admin cancel booking #${booking.id})`);
    await queries.releasePromoForBooking(booking.id);
  }

  queries.auditLog({ ...actorOf(req), action: 'booking_cancelled', target: `booking:${req.params.id}`, detail: refunded ? `refunded ${refundedCents} cents` : (creditsRestored ? `${creditsRestored} credits restored` : (wantRefund ? 'no refund' : 'no refund (admin choice)')), ip: req.ip });

  let emailed = true;
  try {
    await sendBookingCancelledEmail(booking, { refunded, refundedCents, creditsRestored, sessionCancelled: false });
  } catch (e) {
    emailed = false;
    console.error('Cancellation email failed (non-fatal):', e.message);
  }

  await promoteWaitlist(booking);

  res.json({
    ok: true,
    emailed,
    refunded,
    refund_failed: refundFailed,
    already_refunded: alreadyRefunded,
    payment_processing: payStatus === 'processing',
    refund_skipped: !wantRefund,
    refunded_cents: refundedCents,
    credits_restored: creditsRestored,
    gift_restored_cents: giftRestored ? giftRestored.restored_cents : 0,
  });
});

// Boeking verzetten naar een ander slot (in overleg met de klant).
// Body: { slot_id, notify = true, force = false }. Betaling blijft ongewijzigd:
// een prijsverschil verrekent de admin zelf (het verschil komt terug in de
// response). force = bewust overboeken als het nieuwe slot vol zit.
router.patch('/bookings/:id/move', requireAdmin, async (req, res) => {
  const bookingId = parseInt(req.params.id);
  const slotId    = parseInt(req.body && req.body.slot_id);
  if (!bookingId || !slotId) return res.status(400).json({ error: 'slot_id is verplicht.' });
  const notify = req.body.notify !== false;
  const force  = req.body.force === true;

  const booking = await queries.getBookingById(bookingId);
  if (!booking) return res.status(404).json({ error: 'Boeking niet gevonden.' });
  if (booking.status !== 'confirmed')
    return res.status(400).json({ error: 'Alleen bevestigde boekingen kunnen worden verzet.' });

  const slot = await queries.getSlotById(slotId);
  if (!slot || slot.is_cancelled) return res.status(404).json({ error: 'Slot niet gevonden of geannuleerd.' });
  const nlTime = require('../utils/nl-time');
  if (!(nlTime.hoursUntil(slot.date, slot.start_time) > 0))
    return res.status(400).json({ error: 'Dit slot is al begonnen of voorbij.' });
  if (slot.is_private && !force)
    return res.status(409).json({ code: 'PRIVATE', error: 'Dit is een privéslot. Weet je zeker dat deze boeking erin moet?' });
  // Credits gelden niet voor specials en custom types (zelfde regel als bij boeken)
  if (Number(booking.credits_used) > 0 && noCredits(slot))
    return res.status(400).json({ error: 'Deze boeking is (deels) met credits betaald en kan niet naar een special of custom sessie: die vallen buiten het membership en de strippenkaart.' });

  let moved;
  try {
    moved = await queries.moveBookingToSlot(bookingId, slotId, { force });
  } catch (err) {
    if (err.code === 'NO_CAPACITY') return res.status(409).json({ code: 'NO_CAPACITY', error: err.message, spots_left: err.spots_left });
    if (['SLOT_NOT_FOUND', 'BOOKING_NOT_FOUND'].includes(err.code)) return res.status(404).json({ error: err.message });
    if (['NOT_CONFIRMED', 'SAME_SLOT'].includes(err.code)) return res.status(400).json({ error: err.message });
    throw err;
  }

  const updated = await queries.getBookingById(bookingId);
  const fromLabel = `${booking.date} ${booking.start_time}`;
  queries.auditLog({ ...actorOf(req), action: 'booking_moved', target: `booking:${bookingId}`, detail: `slot ${moved.from_slot_id} (${fromLabel}) -> ${slotId} (${slot.date} ${slot.start_time})${moved.overbooked ? ' [overboekt]' : ''}${notify ? '' : ' [geen mail]'}`, ip: req.ip });

  let emailed = false;
  if (notify) {
    try {
      await sendBookingMovedEmail(updated, booking);
      emailed = true;
    } catch (e) {
      console.error(`Move email failed for booking #${bookingId} (non-fatal):`, e.message);
    }
  }

  // Plek in het oude slot is vrijgekomen: wachtlijst doorschuiven
  await promoteWaitlist(booking);

  const newPrice = slot.is_private ? null : Number(slot.price_cents) * (booking.group_size || 1);
  res.json({
    ok: true,
    emailed,
    overbooked: moved.overbooked,
    paid_cents: booking.total_cents,
    new_price_cents: newPrice,
  });
});

// ─── Slots ───────────────────────────────────────────────────────────────────

// Speciale editie (bijv. "Singles edition"): vrij label, getrimd; null als leeg.
// Geeft { error } terug als het label te lang is.
const EDITION_MAX = 60;
function parseEdition(raw) {
  const value = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!value) return { edition: null };
  if (value.length > EDITION_MAX) return { error: `Editie-label is te lang (max ${EDITION_MAX} tekens).` };
  return { edition: value };
}

// Prijs in centen (p.p., of totaal bij privéverhuur): null = standaard van het
// sessietype, 0 = gratis.
const PRICE_MAX_CENTS = 1000000;
function parsePriceCents(raw) {
  if (raw === undefined || raw === null || raw === '') return { price: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > PRICE_MAX_CENTS)
    return { error: 'Prijs moet een heel bedrag in centen tussen €0 en €10.000 zijn.' };
  return { price: n };
}

// Special (los sessietype): naam en prijs per slot zijn verplicht
async function validateSpecial(sessionTypeId, edition, priceCents, isPrivate) {
  if (isPrivate) return null;
  const types = await queries.getAllSessionTypes();
  const type  = types.find(t => t.id === parseInt(sessionTypeId));
  if (!type || !isSpecial(type)) return null;
  if (!edition) return 'Geef de special een naam (bijv. "Aufguss mini masterclass").';
  if (priceCents === null || priceCents === undefined) return 'Vul een prijs per persoon in voor de special (0 = gratis).';
  return null;
}

// Ambient: de eerste groep (20:00, sauna eerst) kost standaard €2,50 meer dan
// de tweede groep (21:30). Geldt alleen als er geen eigen prijs is ingevuld.
const AMBIENT_EARLY_START = '20:00';
const AMBIENT_EARLY_PRICE_CENTS = 2750;
function defaultSlotPrice(type, startTime, price) {
  if (price !== null && price !== undefined) return price;
  if (type && /ambient/i.test(type.name || '') && String(startTime).slice(0, 5) === AMBIENT_EARLY_START)
    return AMBIENT_EARLY_PRICE_CENTS;
  return price;
}

router.get('/slots', requireStaff(['slots', 'generate']), async (req, res) => {
  const slots = await queries.getAllSlots(req.query);
  res.json(slots);
});

// Datum 'YYYY-MM-DD' en tijden 'HH:MM': één slot met een ander formaat liet
// de analytics-queries (ts.date::date, SUBSTRING(start_time)) crashen
function slotTimesError(date, start, end) {
  const d = String(date || ''), a = String(start || ''), b = String(end || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d + 'T00:00:00Z')))
    return 'Ongeldige datum (verwacht JJJJ-MM-DD).';
  const time = /^([01]\d|2[0-3]):[0-5]\d(:00)?$/;
  if (!time.test(a) || !time.test(b)) return 'Ongeldige tijd (verwacht UU:MM).';
  if (b.slice(0, 5) <= a.slice(0, 5)) return 'De eindtijd moet na de begintijd liggen.';
  return null;
}

router.post('/slots/bulk', requireStaff('generate'), async (req, res) => {
  const { slots } = req.body;
  if (!Array.isArray(slots) || !slots.length)
    return res.status(400).json({ error: 'slots array is required' });

  const artist = slots[0] && slots[0].artist ? String(slots[0].artist).trim() : null;
  if (artist && artist.length > 100)
    return res.status(400).json({ error: 'Artiestnaam is te lang (max 100 tekens).' });
  const bulkEdition = parseEdition(slots[0] && slots[0].edition);
  if (bulkEdition.error) return res.status(400).json({ error: bulkEdition.error });
  const bulkPrice = parsePriceCents(slots[0] && slots[0].price_cents);
  if (bulkPrice.error) return res.status(400).json({ error: bulkPrice.error });
  const specialError = await validateSpecial(slots[0] && slots[0].session_type_id, bulkEdition.edition, bulkPrice.price, false);
  if (specialError) return res.status(400).json({ error: specialError });

  const results = { created: 0, skipped: 0, errors: [], conflicts: [] };
  const typesById = new Map((await queries.getAllSessionTypes()).map(t => [t.id, t]));
  for (const s of slots) {
    try {
      const timesError = slotTimesError(s.date, s.start_time, s.end_time);
      if (timesError) throw new Error(timesError);
      // Custom types (bijv. massage) lopen naast de sauna: geen overlapcheck
      const overlap = isCustom(typesById.get(parseInt(s.session_type_id))) ? null
        : await queries.findOverlappingSlot(s.date, s.start_time, s.end_time);
      if (overlap) {
        results.skipped++;
        results.conflicts.push(`${s.date}: overlapt met ${overlap.session_name} ${String(overlap.start_time).slice(0, 5)}-${String(overlap.end_time).slice(0, 5)}`);
        continue;
      }
      const price = parsePriceCents(s.price_cents);
      if (price.error) throw new Error(price.error);
      const slotPrice = defaultSlotPrice(typesById.get(parseInt(s.session_type_id)), s.start_time, price.price);
      await queries.createSlot(s.session_type_id, s.date, s.start_time, s.end_time, s.max_capacity || null, s.notes || null, slotPrice, false, s.artist ? String(s.artist).trim() : null, parseEdition(s.edition).edition || null);
      results.created++;
    } catch (err) {
      results.skipped++;
      results.errors.push(`${s.date} ${s.start_time}: ${err.message}`);
    }
  }
  res.json(results);
});

router.post('/slots', requireAdmin, async (req, res) => {
  const { session_type_id, date, start_time, end_time, max_capacity, notes, price_cents, is_private, artist } = req.body;
  if (!session_type_id || !date || !start_time || !end_time)
    return res.status(400).json({ error: 'session_type_id, date, start_time, end_time are required' });
  const createTimesError = slotTimesError(date, start_time, end_time);
  if (createTimesError) return res.status(400).json({ error: createTimesError });
  if (is_private && (!max_capacity || !price_cents || price_cents <= 0))
    return res.status(400).json({ error: 'Privéverhuur vereist aantal personen en een totaalprijs boven €0.' });
  if (artist && String(artist).length > 100)
    return res.status(400).json({ error: 'Artiestnaam is te lang (max 100 tekens).' });
  const { edition, error: editionError } = parseEdition(req.body.edition);
  if (editionError) return res.status(400).json({ error: editionError });
  const { price: priceClean, error: priceError } = parsePriceCents(price_cents);
  if (priceError) return res.status(400).json({ error: priceError });
  const specialError = await validateSpecial(session_type_id, edition, priceClean, !!is_private);
  if (specialError) return res.status(400).json({ error: specialError });

  // Zelfde overlapcheck als /slots/bulk: er is maar één sauna. Met
  // allow_overlap kan de admin bewust doorzetten (bijv. een publiek slot
  // naast een privéboeking op dezelfde tijd openzetten).
  const createType = is_private ? null : (await queries.getAllSessionTypes()).find(t => t.id === parseInt(session_type_id));
  if (req.body.allow_overlap !== true && !isCustom(createType)) {
    const overlap = await queries.findOverlappingSlot(date, start_time, end_time);
    if (overlap)
      return res.status(409).json({ code: 'OVERLAP', error: `Overlapt met ${overlap.session_name} ${String(overlap.start_time).slice(0, 5)}-${String(overlap.end_time).slice(0, 5)}.` });
  }

  const slot = await queries.createSlot(session_type_id, date, start_time, end_time, max_capacity, notes, defaultSlotPrice(createType, start_time, priceClean), !!is_private, artist ? String(artist).trim() : null, edition);
  res.status(201).json({ id: slot.id });
});

router.put('/slots/:id', requireAdmin, async (req, res) => {
  const { session_type_id, date, start_time, end_time, max_capacity, notes, price_cents, is_private, artist } = req.body;
  if (!date || !start_time || !end_time)
    return res.status(400).json({ error: 'date, start_time, end_time are required' });
  const updateTimesError = slotTimesError(date, start_time, end_time);
  if (updateTimesError) return res.status(400).json({ error: updateTimesError });
  if (session_type_id !== undefined && session_type_id !== null) {
    const types = await queries.getSessionTypes();
    if (!types.some(t => t.id === parseInt(session_type_id)))
      return res.status(400).json({ error: 'Onbekend sessietype.' });
  }
  if (is_private && (!max_capacity || !price_cents || price_cents <= 0))
    return res.status(400).json({ error: 'Privéverhuur vereist aantal personen en een totaalprijs boven €0.' });
  if (artist && String(artist).length > 100)
    return res.status(400).json({ error: 'Artiestnaam is te lang (max 100 tekens).' });
  const { edition, error: editionError } = parseEdition(req.body.edition);
  if (editionError) return res.status(400).json({ error: editionError });
  const { price: priceClean, error: priceError } = parsePriceCents(price_cents);
  if (priceError) return res.status(400).json({ error: priceError });
  // Bij bewerken zonder typewijziging geldt het huidige type van het slot
  const existingSlot = await queries.getSlotById(parseInt(req.params.id));
  if (!existingSlot) return res.status(404).json({ error: 'Slot niet gevonden.' });
  const specialError = await validateSpecial(session_type_id || existingSlot.session_type_id, edition, priceClean, !!is_private);
  if (specialError) return res.status(400).json({ error: specialError });

  // Zelfde overlapcheck als /slots/bulk (het slot zelf telt niet mee);
  // allow_overlap laat de admin bewust doorzetten. Custom types: geen check.
  const editType = (await queries.getAllSessionTypes()).find(t => t.id === parseInt(session_type_id || existingSlot.session_type_id));
  if (req.body.allow_overlap !== true && !(isCustom(editType) && !is_private)) {
    const overlap = await queries.findOverlappingSlot(date, start_time, end_time, parseInt(req.params.id));
    if (overlap)
      return res.status(409).json({ code: 'OVERLAP', error: `Overlapt met ${overlap.session_name} ${String(overlap.start_time).slice(0, 5)}-${String(overlap.end_time).slice(0, 5)}.` });
  }

  await queries.updateSlot(req.params.id, { session_type_id: session_type_id ? parseInt(session_type_id) : null, date, start_time, end_time, max_capacity, notes, price_cents: priceClean, is_private, artist: artist ? String(artist).trim() : null, edition });
  res.json({ ok: true });
});

// PATCH /api/admin/slots/:id/booking-closed - online boeken (en wachtlijst)
// voor publiek dicht- of openzetten. Bestaande boekingen blijven staan.
router.patch('/slots/:id/booking-closed', requireAdmin, async (req, res) => {
  if (typeof req.body.closed !== 'boolean')
    return res.status(400).json({ error: 'closed (true/false) is verplicht' });
  const row = await queries.setSlotBookingClosed(req.params.id, req.body.closed);
  if (!row) return res.status(404).json({ error: 'Slot not found' });
  queries.auditLog({ ...actorOf(req), action: row.booking_closed ? 'slot_booking_closed' : 'slot_booking_opened', target: `slot:${row.id}`, ip: req.ip });
  res.json(row);
});

router.delete('/slots/:id', requireAdmin, async (req, res) => {
  const slotId = req.params.id;
  await queries.cancelSlot(slotId);

  // Alle actieve boekingen annuleren: betaalde terugstorten + iedereen mailen.
  // Per boeking atomair claimen (klant kan op hetzelfde moment zelf annuleren)
  // en bijhouden wélke refunds mislukken, zodat de admin die kan nalopen.
  const bookings = await queries.getActiveBookingsForSlot(slotId);
  let refunds = 0;
  let cancelled = 0;
  const failedRefunds = [];
  // Eén mail per klant, ook als die meerdere boekingen in dit slot had:
  // bedragen en credits worden per e-mailadres opgeteld
  const mailPerCustomer = new Map();
  for (const b of bookings) {
    const claimed = await queries.claimBookingCancel(b.id);
    if (!claimed) continue;
    cancelled++;
    const refund = await refundBookingCharge(claimed, 100);
    if (refund.refunded) refunds++;
    if (refund.failed) failedRefunds.push({ booking_id: b.id, customer: b.customer_name, email: b.customer_email, cents: claimed.total_cents });
    await cancelOpenIntent(claimed);
    let creditsRestored = 0;
    if (Number(claimed.credits_used) > 0) {
      const restored = await queries.restoreCreditsForBooking(claimed);
      if (restored) creditsRestored = Number(claimed.credits_used);
    }
    const giftRestored = await queries.restoreGiftCardForBooking(b.id, 100);
    if (giftRestored) console.log(`✓ Gift card ${giftRestored.gift_card_id}: ${giftRestored.restored_cents} cents restored (slot delete, booking #${b.id})`);
    await queries.releasePromoForBooking(b.id);
    const key = String(b.customer_email || '').toLowerCase();
    const agg = mailPerCustomer.get(key) || { booking: b, refunded: false, refundedCents: 0, creditsRestored: 0 };
    agg.refunded = agg.refunded || refund.refunded;
    agg.refundedCents += refund.refundedCents;
    agg.creditsRestored += creditsRestored;
    mailPerCustomer.set(key, agg);
  }
  for (const agg of mailPerCustomer.values()) {
    try {
      await sendBookingCancelledEmail(agg.booking, { refunded: agg.refunded, refundedCents: agg.refundedCents, creditsRestored: agg.creditsRestored, sessionCancelled: true });
    } catch (e) {
      console.error(`Cancellation email failed for booking #${agg.booking.id} (non-fatal):`, e.message);
    }
  }

  // Vooruitbetaalde wachtlijst-plekken terugstorten + mailen
  const waiters = await queries.getUnclaimedPaidWaitlistForSlot(slotId);
  for (const w of waiters) {
    try {
      // Gratis wachtlijstplekken hebben geen payment intent - alleen mailen
      if (w.stripe_payment_intent_id) {
        try {
          await stripe.refunds.create({ payment_intent: w.stripe_payment_intent_id });
          refunds++;
        } catch (e) {
          if (e.code !== 'charge_already_refunded') throw e;
        }
      }
      await queries.markWaitlistRefunded(w.id);
      try {
        await sendBookingCancelledEmail(w, { refunded: !!w.stripe_payment_intent_id, sessionCancelled: true });
      } catch (e) {
        console.error(`Cancellation email failed for waitlist #${w.id} (non-fatal):`, e.message);
      }
    } catch (e) {
      console.error(`Waitlist refund failed for entry #${w.id} (non-fatal):`, e.message);
      failedRefunds.push({ waitlist_id: w.id, customer: w.customer_name, email: w.customer_email, cents: w.total_cents });
    }
  }

  queries.auditLog({ ...actorOf(req), action: 'slot_cancelled', target: `slot:${slotId}`, detail: `${cancelled} bookings cancelled, ${refunds} refunds, ${failedRefunds.length} refund failures`, ip: req.ip });
  res.json({ ok: true, cancelled_bookings: cancelled, refunds, failed_refunds: failedRefunds });
});

// ─── Session types ────────────────────────────────────────────────────────────

router.get('/session-types', requireStaff(null), async (req, res) => {
  const types = await queries.getAllSessionTypes();
  res.json(types);
});

// Custom sessietypes (bijv. massages): naam, korte tekst (NL/EN), duur, prijs,
// capaciteit, kleur en optioneel een externe link. Namen die aan bestaande
// logica hangen (Special, Ambient, Aufguss) zijn niet toegestaan.
const RESERVED_TYPE_NAME = /^special$|ambient|aufguss|opgieting/i;
async function parseCustomType(body, existingId = null) {
  const str = (v) => String(v == null ? '' : v).trim();
  const name = str(body.name);
  if (!name) return { error: 'Geef het een naam (bijv. "Massage").' };
  if (name.length > 60) return { error: 'Naam is te lang (max 60 tekens).' };
  if (RESERVED_TYPE_NAME.test(name)) return { error: 'Deze naam is gereserveerd voor een bestaand sessietype. Kies een andere naam.' };
  const clash = (await queries.getAllSessionTypes()).find(t => t.id !== existingId && t.name.trim().toLowerCase() === name.toLowerCase());
  if (clash) return { error: `Er bestaat al een sessietype "${clash.name}".` };
  const description = str(body.description), description_nl = str(body.description_nl);
  if (description.length > 400 || description_nl.length > 400) return { error: 'Omschrijving is te lang (max 400 tekens).' };
  const duration = parseInt(body.duration_min);
  if (!(duration >= 5 && duration <= 600)) return { error: 'Duur moet tussen 5 en 600 minuten liggen.' };
  const price = Math.round(Number(body.price_cents));
  if (!Number.isFinite(price) || price < 0 || price > 100000) return { error: 'Vul een geldige prijs in (0 of meer).' };
  const cap = parseInt(body.max_capacity);
  if (!(cap >= 1 && cap <= 50)) return { error: 'Aantal plekken moet tussen 1 en 50 liggen.' };
  const color = /^#[0-9a-f]{6}$/i.test(str(body.color)) ? str(body.color) : '#8C5A44';
  const url = str(body.external_url);
  if (url && (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 500)) return { error: 'De link moet beginnen met https:// (max 500 tekens).' };
  return { type: {
    name, description: description || null, description_nl: description_nl || null,
    duration_min: duration, price_cents: price, max_capacity: cap, color,
    is_active: body.is_active !== false, external_url: url || null,
  } };
}

router.post('/session-types', requireAdmin, async (req, res) => {
  const { type, error } = await parseCustomType(req.body);
  if (error) return res.status(400).json({ error });
  const created = await queries.createCustomSessionType(type);
  queries.auditLog({ ...actorOf(req), action: 'session_type_created', target: `session_type:${created.id}`, detail: created.name, ip: req.ip });
  res.status(201).json(created);
});

router.put('/session-types/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id);
  const { type, error } = await parseCustomType(req.body, id);
  if (error) return res.status(400).json({ error });
  const updated = await queries.updateCustomSessionType(id, type);
  if (!updated) return res.status(404).json({ error: 'Alleen custom sessietypes kunnen hier worden aangepast.' });
  queries.auditLog({ ...actorOf(req), action: 'session_type_updated', target: `session_type:${id}`, detail: updated.name, ip: req.ip });
  res.json(updated);
});

// ─── Analytics ────────────────────────────────────────────────────────────────

router.get('/analytics', requireStaff('revenue'), async (req, res) => {
  const data = await queries.getAnalytics();
  res.json(data);
});

// ─── Schedule ────────────────────────────────────────────────────────────

router.get('/schedule', requireStaff('schedule'), async (req, res) => {
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const rows = await queries.getScheduleByDate(date);
  // Privé-notities zijn alleen voor de admin zelf
  if (!req.admin) rows.forEach(r => { delete r.admin_notes_private; });

  // Aufguss-historie per gast: welke opgietingen had iedereen de laatste
  // (max 3) keren - alleen opvragen voor gasten in Aufguss-slots vandaag
  const aufgussUserIds = [...new Set(rows
    .filter(r => /aufguss|opgieting/i.test(r.session_name || '') && r.user_id)
    .map(r => r.user_id))];
  if (aufgussUserIds.length) {
    const history = await queries.getAufgussHistoryForUsers(aufgussUserIds, date);
    const byUser = {};
    for (const h of history) (byUser[h.user_id] = byUser[h.user_id] || []).push({ date: h.date, variant: h.variant });
    rows.forEach(r => {
      if (r.user_id && byUser[r.user_id] && /aufguss|opgieting/i.test(r.session_name || ''))
        r.aufguss_history = byUser[r.user_id];
    });
  }
  res.json(rows);
});

// PUT /api/admin/aufguss-variant - opgieting van een Aufguss-slot vastleggen
// (vooraf plannen of achteraf corrigeren). Intern logboek, nooit publiek.
router.put('/aufguss-variant', requireStaff('schedule'), async (req, res) => {
  const slotId  = parseInt(req.body.slot_id);
  const variant = String(req.body.variant || '');
  if (!slotId) return res.status(400).json({ error: 'slot_id is required' });
  if (variant.length > 100) return res.status(400).json({ error: 'Variant is te lang (max 100 tekens).' });
  const slot = await queries.getSlotById(slotId);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });

  const saved = await queries.setAufgussVariant(slotId, variant, req.admin ? 'admin' : (req.staff && req.staff.name) || 'staff');
  queries.auditLog({ ...actorOf(req), action: saved ? 'aufguss_variant_saved' : 'aufguss_variant_deleted', target: `slot:${slotId}`, detail: variant.trim() || null, ip: req.ip });
  res.json(saved || { time_slot_id: slotId, variant: '' });
});

router.patch('/bookings/:id/checkin', requireStaff('schedule'), async (req, res) => {
  const { checked_in } = req.body;
  await queries.checkInBooking(req.params.id, !!checked_in);
  res.json({ ok: true });
});

// ─── Dagnotitie op het rooster ───────────────────────────────────────────
// Lezen: iedereen met rooster-toegang. Schrijven: alleen de admin.

function validNoteDate(d) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
}

router.get('/schedule-note', requireStaff('schedule'), async (req, res) => {
  if (!validNoteDate(req.query.date)) return res.status(400).json({ error: 'date (YYYY-MM-DD) is required' });
  const note = await queries.getScheduleNote(req.query.date);
  res.json(note || { date: req.query.date, note: '' });
});

router.put('/schedule-note', requireAdmin, async (req, res) => {
  const { date, note } = req.body;
  if (!validNoteDate(date)) return res.status(400).json({ error: 'date (YYYY-MM-DD) is required' });
  if (note && String(note).length > 2000)
    return res.status(400).json({ error: 'Notitie is te lang (max 2000 tekens).' });
  const saved = await queries.setScheduleNote(date, String(note || ''), 'admin');
  queries.auditLog({ ...actorOf(req), action: saved ? 'schedule_note_saved' : 'schedule_note_deleted', target: `schedule_note:${date}`, ip: req.ip });
  res.json(saved || { date, note: '' });
});

// ─── Customers ───────────────────────────────────────────────────────────

router.get('/customers', requireStaff('customers'), async (req, res) => {
  const users = await queries.getAllUsers();
  // Privé-notities zijn alleen voor de admin zelf
  if (!req.admin) users.forEach(u => { delete u.admin_notes_private; });
  res.json(users);
});

router.get('/customers/export.csv', requireStaff('customers'), async (req, res) => {
  const users = await queries.getAllUsers();
  queries.auditLog({ ...actorOf(req), action: 'csv_export', target: 'customers', detail: `${users.length} rows`, ip: req.ip });

  const header = 'id,name,email,bookings,created_at\n';
  const rows   = users.map(u => [
    u.id,
    u.name,
    u.email,
    u.booking_count,
    u.created_at instanceof Date ? u.created_at.toISOString() : u.created_at,
  ].map(csvCell).join(',')).join('\n');

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="soki-klanten.csv"');
  res.send(header + rows);
});

// Verdeling: hoeveel klanten zijn 0, 1, 2, ... keer geweest
router.get('/customers/visits', requireStaff('customers'), async (req, res) => {
  const users = await queries.getCustomerVisitCounts();
  const buckets = new Map();
  for (const u of users) buckets.set(u.visits, (buckets.get(u.visits) || 0) + 1);
  res.json([...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([visits, customers]) => ({ visits, customers })));
});

// Export van klanten met precies ?visits=N bezoeken (zonder parameter: iedereen)
router.get('/customers/visits/export.csv', requireStaff('customers'), async (req, res) => {
  const all = await queries.getCustomerVisitCounts();
  const raw = req.query.visits;
  const n = raw === undefined || raw === '' ? null : parseInt(raw, 10);
  if (raw !== undefined && raw !== '' && !(Number.isInteger(n) && n >= 0))
    return res.status(400).json({ error: 'visits moet een geheel getal zijn.' });
  const users = n === null ? all : all.filter(u => u.visits === n);
  queries.auditLog({ ...actorOf(req), action: 'csv_export', target: 'customers_visits', detail: `${n === null ? 'alle' : n + 'x'}: ${users.length} rows`, ip: req.ip });

  const header = 'email,name,visits,marketing_opt_in\n';
  const rows = users.map(u => [u.email, u.name, u.visits, u.marketing_opt_in_at ? 'ja' : 'nee'].map(csvCell).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="soki-klanten-${n === null ? 'alle-bezoeken' : n + 'x-geweest'}.csv"`);
  res.send(header + rows);
});

router.get('/customers/:id', requireStaff('customers'), async (req, res) => {
  const bookings = await queries.getUserBookings(req.params.id);
  res.json(bookings);
});

// Ook voor roostermedewerkers: zij zien de notities al en moeten ze kunnen bijwerken
router.patch('/customers/:id/notes', requireStaff(['customers', 'schedule']), async (req, res) => {
  const { notes, private_notes } = req.body;
  await queries.updateUserAdminNotes(req.params.id, notes ?? null);
  // Privé-notitie kan alleen de admin zelf lezen én schrijven
  if (req.admin && private_notes !== undefined)
    await queries.updateUserPrivateNotes(req.params.id, private_notes ?? null);
  res.json({ ok: true });
});

// GET /api/admin/kantine-link - permanente deelbare link voor de koks van Kantine
// (zelfde sleutelafleiding als in server.js: HMAC van JWT_SECRET, dus altijd geldig)
router.get('/kantine-link', requireAdmin, async (_req, res) => {
  const crypto = require('crypto');
  const key = crypto.createHmac('sha256', process.env.KANTINE_KEY_SECRET || process.env.JWT_SECRET || 'dev_secret_change_me')
    .update('kantine-combi-view').digest('hex').slice(0, 32);
  res.json({ url: `${process.env.BASE_URL || 'http://localhost:3001'}/kantine?key=${key}` });
});

// PATCH /api/admin/customers/:id/volunteer  { on } - vrijwilliger (crew): eigen plek gratis
router.patch('/customers/:id/volunteer', requireAdmin, async (req, res) => {
  if (typeof req.body.on !== 'boolean') return res.status(400).json({ error: 'Kies aan of uit.' });
  const user = await queries.getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'Klant niet gevonden.' });
  await queries.setUserVolunteer(user.id, req.body.on);
  queries.auditLog({ ...actorOf(req), action: req.body.on ? 'volunteer_on' : 'volunteer_off', target: `user:${user.id}`, ip: req.ip });
  res.json({ ok: true, is_volunteer: req.body.on });
});

// PATCH /api/admin/customers/:id/discount - vaste korting op losse sessies (bv. medehuurders)
router.patch('/customers/:id/discount', requireAdmin, async (req, res) => {
  const pct = Number(req.body.pct);
  if (!Number.isInteger(pct) || pct < 0 || pct > 100)
    return res.status(400).json({ error: 'Kortingspercentage moet een geheel getal tussen 0 en 100 zijn.' });

  const user = await queries.getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'Klant niet gevonden.' });

  await queries.setUserDiscount(user.id, pct);
  res.json({ ok: true, discount_pct: pct });
});

// POST /api/admin/customers/:id/credits - gratis credits geven als €0-punchpass
router.post('/customers/:id/credits', requireAdmin, async (req, res) => {
  const credits = Number(req.body.credits);
  if (!Number.isFinite(credits) || credits <= 0 || credits > 100)
    return res.status(400).json({ error: 'Aantal credits moet tussen 0 en 100 liggen.' });

  const user = await queries.getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'Klant niet gevonden.' });

  const pass = await queries.createPunchPass(user.id, { bundle_name: 'Cadeau credits', credits, price_cents: 0 }, null);
  res.status(201).json({ id: pass.id, credits: Number(pass.credits), expires_at: pass.expires_at });
});

// ─── Messages ─────────────────────────────────────────────────────────────────

// GET /api/admin/messages
router.get('/messages', requireStaff('messages'), async (req, res) => {
  const msgs = await queries.getAllMessages();
  res.json(msgs);
});

// GET /api/admin/messages/unread-count
router.get('/messages/unread-count', requireStaff('messages'), async (req, res) => {
  const count = await queries.getUnreadMessageCount();
  res.json({ count });
});

// PATCH /api/admin/messages/:id/read
router.patch('/messages/:id/read', requireStaff('messages'), async (req, res) => {
  await queries.markMessageRead(req.params.id);
  res.json({ ok: true });
});

// POST /api/admin/messages/:id/reply
router.post('/messages/:id/reply', requireStaff('messages'), async (req, res) => {
  const { body } = req.body;
  if (!body) return res.status(400).json({ error: 'body is required' });

  const message = await queries.getMessageById(req.params.id);
  if (!message) return res.status(404).json({ error: 'Message not found' });

  const reply = await queries.replyToMessage(req.params.id, body.trim(), true);

  // Send reply email to customer (non-fatal)
  try {
    const { sendMessageReply } = require('../utils/email');
    await sendMessageReply({
      customer_name:    message.user_name,
      customer_email:   message.user_email,
      original_subject: message.subject,
      original_body:    message.body,
      reply_body:       body.trim(),
    });
  } catch (e) { console.error('Reply email failed:', e.message); }

  res.status(201).json(reply);
});

// ─── Enhanced Analytics ──────────────────────────────────────────────────────

router.get('/analytics/enhanced', requireStaff('revenue'), async (req, res) => {
  try {
  const { getPool } = require('../db/database');
  const pool = getPool();

  const [
    revenuePerWeek,
    occupancy,
    peakDays,
    customerRetention,
    forwardView,
    subscriptionMRR,
    cancellationRate,
    revenuePerMonth,
  ] = await Promise.all([

    // 1. Weekly revenue for last 12 weeks (confirmed bookings + gift card + punch pass sales)
    pool.query(`
      -- Ook de komende 8 weken: wat daar staat is al geboekte omzet (future)
      SELECT week, SUM(revenue_cents)::int AS revenue_cents, SUM(bookings)::int AS bookings,
             week > TO_CHAR((NOW() AT TIME ZONE 'Europe/Amsterdam')::date, 'IYYY-"W"IW') AS future
      FROM (
        SELECT
          TO_CHAR(ts.date::date, 'IYYY-"W"IW') AS week,
          ${bookingRevenueSql('b')} AS revenue_cents,
          CASE WHEN b.status = 'confirmed' THEN 1 ELSE 0 END AS bookings
        FROM bookings b
        JOIN time_slots ts ON ts.id = b.time_slot_id
        WHERE b.status IN ('confirmed', 'cancelled')
          AND ts.date >= TO_CHAR(DATE_TRUNC('week', CURRENT_DATE - INTERVAL '11 weeks'), 'YYYY-MM-DD')
          AND ts.date <= TO_CHAR(CURRENT_DATE + INTERVAL '8 weeks', 'YYYY-MM-DD')
        UNION ALL
        SELECT
          TO_CHAR((g.created_at AT TIME ZONE 'Europe/Amsterdam')::date, 'IYYY-"W"IW') AS week,
          g.initial_amount_cents AS revenue_cents,
          0 AS bookings
        FROM gift_cards g
        WHERE g.stripe_payment_intent_id IS NOT NULL AND g.refunded_at IS NULL
          AND g.created_at >= DATE_TRUNC('week', CURRENT_DATE - INTERVAL '11 weeks')
        UNION ALL
        SELECT
          TO_CHAR((p.created_at AT TIME ZONE 'Europe/Amsterdam')::date, 'IYYY-"W"IW') AS week,
          p.price_cents AS revenue_cents,
          0 AS bookings
        FROM punch_passes p
        WHERE p.stripe_payment_intent_id IS NOT NULL
          AND p.refunded_at IS NULL
          AND p.created_at >= DATE_TRUNC('week', CURRENT_DATE - INTERVAL '11 weeks')
        UNION ALL
        SELECT
          TO_CHAR((m.paid_at AT TIME ZONE 'Europe/Amsterdam')::date, 'IYYY-"W"IW') AS week,
          m.amount_cents - m.refunded_cents AS revenue_cents,
          0 AS bookings
        FROM membership_payments m
        WHERE m.paid_at >= DATE_TRUNC('week', CURRENT_DATE - INTERVAL '11 weeks')
      ) x
      GROUP BY week
      ORDER BY week
    `),

    // 2. Occupancy rate per session type (last 30 days)
    pool.query(`
      SELECT
        st.name,
        st.color,
        COUNT(ts.id)::int AS total_slots,
        COALESCE(SUM(COALESCE(ts.max_capacity, st.max_capacity)), 0)::int AS total_capacity,
        COALESCE(SUM(bk.booked), 0)::int AS booked
      FROM session_types st
      LEFT JOIN time_slots ts ON ts.session_type_id = st.id
        AND ts.date >= TO_CHAR(CURRENT_DATE - INTERVAL '30 days', 'YYYY-MM-DD')
        AND ts.date <= TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD')
        AND ts.is_cancelled = FALSE
      LEFT JOIN (
        SELECT time_slot_id, SUM(group_size)::int AS booked
        FROM bookings
        WHERE status != 'cancelled'
          AND (status != 'pending' OR hold_until IS NULL OR hold_until > NOW())
        GROUP BY time_slot_id
      ) bk ON bk.time_slot_id = ts.id
      WHERE st.is_active = TRUE
      GROUP BY st.id, st.name, st.color
      ORDER BY st.price_cents
    `),

    // 3. Peak days heatmap - bookings by day-of-week and hour
    pool.query(`
      SELECT
        EXTRACT(DOW FROM ts.date::date)::int AS dow,
        SUBSTRING(ts.start_time, 1, 2)::int AS hour,
        SUM(b.group_size)::int AS bookings
      FROM bookings b
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.status = 'confirmed' AND NOT COALESCE(st.is_custom, FALSE)
        AND ts.date >= TO_CHAR(CURRENT_DATE - INTERVAL '90 days', 'YYYY-MM-DD')
        AND ts.date <= TO_CHAR(CURRENT_DATE + INTERVAL '30 days', 'YYYY-MM-DD')
      GROUP BY dow, hour
      ORDER BY dow, hour
    `),

    // 4. New vs returning customers per month (last 6 months)
    pool.query(`
      -- Unieke klanten per maand (niet boekingen), alleen bevestigde
      -- saunaboekingen (geen custom types zoals massage), NL-tijd
      WITH sauna AS (
        SELECT b.user_id, DATE_TRUNC('month', b.created_at AT TIME ZONE 'Europe/Amsterdam') AS m
        FROM bookings b
        JOIN time_slots ts ON ts.id = b.time_slot_id
        JOIN session_types st ON st.id = ts.session_type_id
        WHERE b.status = 'confirmed' AND NOT COALESCE(st.is_custom, FALSE)
      ),
      first_bookings AS (
        SELECT user_id, MIN(m) AS first_m FROM sauna GROUP BY user_id
      ),
      monthly AS (
        SELECT DISTINCT
          TO_CHAR(s.m, 'YYYY-MM') AS month,
          s.user_id,
          CASE WHEN s.m = fb.first_m THEN 'new' ELSE 'returning' END AS customer_type
        FROM sauna s
        JOIN first_bookings fb ON fb.user_id = s.user_id
        WHERE s.m >= DATE_TRUNC('month', (NOW() AT TIME ZONE 'Europe/Amsterdam') - INTERVAL '5 months')
      )
      SELECT
        month,
        COUNT(*) FILTER (WHERE customer_type = 'new')::int AS new_customers,
        COUNT(*) FILTER (WHERE customer_type = 'returning')::int AS returning_customers
      FROM monthly
      GROUP BY month
      ORDER BY month
    `),

    // 5. Forward view - next 14 days slots with fill rate
    pool.query(`
      SELECT
        ts.date,
        ts.start_time,
        ts.end_time,
        st.name AS session_name,
        st.color,
        COALESCE(ts.max_capacity, st.max_capacity) AS capacity,
        COALESCE(SUM(CASE WHEN b.status != 'cancelled' AND (b.status != 'pending' OR b.hold_until IS NULL OR b.hold_until > NOW()) THEN b.group_size ELSE 0 END), 0)::int AS booked
      FROM time_slots ts
      JOIN session_types st ON st.id = ts.session_type_id
      LEFT JOIN bookings b ON b.time_slot_id = ts.id
      WHERE ts.date >= TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD')
        AND ts.date <= TO_CHAR(CURRENT_DATE + INTERVAL '13 days', 'YYYY-MM-DD')
        AND ts.is_cancelled = FALSE
      GROUP BY ts.id, ts.date, ts.start_time, ts.end_time, st.name, st.color, ts.max_capacity, st.max_capacity
      ORDER BY ts.date, ts.start_time
    `),

    // 6. Subscription MRR + active member counts
    pool.query(`
      -- MRR op wat leden echt betalen (laatste betaalde factuur), niet de
      -- huidige planprijs: bestaande leden houden vaak hun oude prijs
      SELECT
        p.name AS plan_name,
        p.price_cents,
        p.credits_per_month,
        COUNT(s.id)::int AS active_count,
        COALESCE(SUM(COALESCE(lp.amount_cents, p.price_cents)) FILTER (WHERE s.id IS NOT NULL), 0)::int AS mrr_cents
      FROM subscription_plans p
      LEFT JOIN subscriptions s ON s.plan_id = p.id AND s.status = 'active'
      LEFT JOIN LATERAL (
        SELECT amount_cents FROM membership_payments mp
        WHERE mp.stripe_subscription_id = s.stripe_subscription_id
        ORDER BY mp.paid_at DESC LIMIT 1
      ) lp ON TRUE
      GROUP BY p.id, p.name, p.price_cents, p.credits_per_month
      ORDER BY p.price_cents
    `),

    // 7. Cancellation rate per month (last 6 months)
    pool.query(`
      SELECT
        TO_CHAR(DATE_TRUNC('month', b.created_at), 'YYYY-MM') AS month,
        COUNT(*) FILTER (WHERE b.status = 'cancelled')::int AS cancelled,
        COUNT(*)::int AS total
      FROM bookings b
      JOIN time_slots ts ON ts.id = b.time_slot_id
      JOIN session_types st ON st.id = ts.session_type_id
      WHERE b.created_at >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '5 months')
        AND NOT COALESCE(st.is_custom, FALSE)
        AND b.status IN ('confirmed', 'cancelled')
        AND COALESCE(b.cancel_reason, '') <> 'unpaid'
      GROUP BY month
      ORDER BY month
    `),

    // 8. Monthly revenue for last 12 months (confirmed bookings + gift card + punch pass sales)
    pool.query(`
      SELECT month, SUM(revenue_cents)::int AS revenue_cents, SUM(bookings)::int AS bookings
      FROM (
        SELECT
          TO_CHAR(DATE_TRUNC('month', ts.date::date), 'YYYY-MM') AS month,
          ${bookingRevenueSql('b')} AS revenue_cents,
          CASE WHEN b.status = 'confirmed' THEN 1 ELSE 0 END AS bookings
        FROM bookings b
        JOIN time_slots ts ON ts.id = b.time_slot_id
        WHERE b.status IN ('confirmed', 'cancelled')
          AND ts.date >= TO_CHAR(DATE_TRUNC('month', CURRENT_DATE - INTERVAL '11 months'), 'YYYY-MM-DD')
          AND ts.date < TO_CHAR(DATE_TRUNC('month', CURRENT_DATE + INTERVAL '1 month'), 'YYYY-MM-DD')
        UNION ALL
        SELECT
          TO_CHAR(DATE_TRUNC('month', g.created_at AT TIME ZONE 'Europe/Amsterdam'), 'YYYY-MM') AS month,
          g.initial_amount_cents AS revenue_cents,
          0 AS bookings
        FROM gift_cards g
        WHERE g.stripe_payment_intent_id IS NOT NULL AND g.refunded_at IS NULL
          AND g.created_at >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '11 months')
        UNION ALL
        SELECT
          TO_CHAR(DATE_TRUNC('month', p.created_at AT TIME ZONE 'Europe/Amsterdam'), 'YYYY-MM') AS month,
          p.price_cents AS revenue_cents,
          0 AS bookings
        FROM punch_passes p
        WHERE p.stripe_payment_intent_id IS NOT NULL
          AND p.refunded_at IS NULL
          AND p.created_at >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '11 months')
        UNION ALL
        SELECT
          TO_CHAR(DATE_TRUNC('month', m.paid_at AT TIME ZONE 'Europe/Amsterdam'), 'YYYY-MM') AS month,
          m.amount_cents - m.refunded_cents AS revenue_cents,
          0 AS bookings
        FROM membership_payments m
        WHERE m.paid_at >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '11 months')
      ) x
      GROUP BY month
      ORDER BY month
    `),
  ]);

  // Compute MRR
  const mrr = subscriptionMRR.rows.reduce((sum, p) => sum + (p.mrr_cents || 0), 0);

  // ── Prognose lopende maand ──
  // Niet lineair extrapoleren op "omzet tot nu ÷ verstreken dagen": sessies in
  // de eerste dagen van de maand zijn grotendeels in de vórige maand geboekt,
  // waardoor de prognose begin oktober absurd hoog uitviel. In plaats daarvan:
  //   gerealiseerd (sessies t/m vandaag)
  // + MAX(al geboekte omzet voor de rest van de maand,
  //       gemiddelde sessieomzet/dag over de laatste 28 dagen × resterende dagen)
  // + cadeaubon-/strippenkaartverkoop deze maand + hun 28-daags gemiddelde × resterende dagen.
  // De MAX zorgt dat al vastgelegde vooruitboekingen de bodem vormen en het
  // historische gemiddelde alleen aanvult waar de rest van de maand nog
  // ondergeboekt is - nooit dubbel geteld.
  const { rows: [proj] } = await pool.query(`
    WITH nl AS (SELECT (NOW() AT TIME ZONE 'Europe/Amsterdam')::date AS today),
    booking_rev AS (
      SELECT ts.date::date AS d,
             SUM(${bookingRevenueSql('b')})::bigint AS cents
      FROM bookings b
      JOIN time_slots ts ON ts.id = b.time_slot_id
      WHERE b.status IN ('confirmed', 'cancelled') AND b.stripe_payment_intent_id IS NOT NULL
      GROUP BY ts.date::date
    ),
    sales AS (
      SELECT (g.created_at AT TIME ZONE 'Europe/Amsterdam')::date AS d, g.initial_amount_cents::bigint AS cents
      FROM gift_cards g WHERE g.stripe_payment_intent_id IS NOT NULL AND g.refunded_at IS NULL
      UNION ALL
      SELECT (p.created_at AT TIME ZONE 'Europe/Amsterdam')::date, p.price_cents::bigint
      FROM punch_passes p WHERE p.stripe_payment_intent_id IS NOT NULL AND p.refunded_at IS NULL
      UNION ALL
      SELECT (m.paid_at AT TIME ZONE 'Europe/Amsterdam')::date, (m.amount_cents - m.refunded_cents)::bigint
      FROM membership_payments m
    )
    SELECT
      (SELECT COALESCE(SUM(cents), 0) FROM booking_rev, nl
        WHERE d >= date_trunc('month', today)::date AND d <= today)::int                        AS realized_cents,
      (SELECT COALESCE(SUM(cents), 0) FROM booking_rev, nl
        WHERE d > today AND d < (date_trunc('month', today) + INTERVAL '1 month')::date)::int   AS committed_cents,
      (SELECT COALESCE(SUM(cents), 0) FROM booking_rev, nl
        WHERE d >= today - 28 AND d < today)::int                                               AS bookings_last28_cents,
      (SELECT COALESCE(SUM(cents), 0) FROM sales, nl
        WHERE d >= date_trunc('month', today)::date AND d <= today)::int                        AS sales_mtd_cents,
      (SELECT COALESCE(SUM(cents), 0) FROM sales, nl
        WHERE d >= today - 28 AND d < today)::int                                               AS sales_last28_cents,
      (SELECT ((date_trunc('month', today) + INTERVAL '1 month')::date - today) - 1 FROM nl)::int AS days_remaining
  `);
  const expectedRestOfMonth = Math.max(
    proj.committed_cents,
    Math.round(proj.bookings_last28_cents / 28 * proj.days_remaining)
  );
  const expectedSales = Math.round(proj.sales_last28_cents / 28 * proj.days_remaining);
  const currentMonthProjection = {
    projected_cents: proj.realized_cents + expectedRestOfMonth + proj.sales_mtd_cents + expectedSales,
    realized_cents:  proj.realized_cents + proj.sales_mtd_cents,
    committed_cents: proj.committed_cents,
  };

  res.json({
    revenuePerWeek:    revenuePerWeek.rows,
    occupancy:         occupancy.rows,
    peakDays:          peakDays.rows,
    customerRetention: customerRetention.rows,
    forwardView:       forwardView.rows,
    subscriptionPlans: subscriptionMRR.rows,
    mrr,
    cancellationRate:  cancellationRate.rows,
    revenuePerMonth:   revenuePerMonth.rows,
    currentMonthProjection,
  });
  } catch (err) {
    console.error('Enhanced analytics error:', err.message);
    res.status(500).json({ error: 'Analytics konden niet worden geladen.' });
  }
});

router.get('/analytics/insights', requireStaff('revenue'), async (req, res) => {
  try {
    res.json(await require('../utils/insights').getInsights(require('../db/database').getPool()));
  } catch (err) {
    console.error('Insights error:', err.message);
    res.status(500).json({ error: 'Inzichten konden niet worden geladen.' });
  }
});

// ─── Uitgelicht (specials-slider + infopagina's) ─────────────────────────────

router.get('/highlights', requireAdmin, async (_req, res) => {
  res.json(await queries.listHighlights({ activeOnly: false }));
});

function parseHighlight(body) {
  const str = (v, max) => {
    const t = v === undefined || v === null ? '' : String(v).trim();
    return t ? t.slice(0, max) : null;
  };
  const f = {
    title_nl: str(body.title_nl, 120), title_en: str(body.title_en, 120),
    label_nl: str(body.label_nl, 40), label_en: str(body.label_en, 40),
    teaser_nl: str(body.teaser_nl, 300), teaser_en: str(body.teaser_en, 300),
    body_nl: str(body.body_nl, 8000), body_en: str(body.body_en, 8000),
    cta_label_nl: str(body.cta_label_nl, 60), cta_label_en: str(body.cta_label_en, 60),
    cta_url: str(body.cta_url, 500), image_path: str(body.image_path, 300),
    sort_order: Number.isInteger(Number(body.sort_order)) ? Number(body.sort_order) : 0,
    is_active: body.is_active !== false,
  };
  if (!f.title_nl) return { error: 'Vul een titel (NL) in.' };
  // Slug = het adres van de infopagina (/special/<slug>)
  f.slug = String(body.slug || f.title_nl).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  if (!f.slug) return { error: 'Ongeldig webadres (slug).' };
  // Alleen een e-mailadres ingevuld: er een mailknop van maken
  if (f.cta_url && /^[^\s@:/]+@[^\s@]+\.[a-z]{2,}$/i.test(f.cta_url)) f.cta_url = 'mailto:' + f.cta_url;
  if (f.cta_url && !/^(https?:\/\/|\/|mailto:[^\s@]+@[^\s@]+|tel:\+?[0-9 ()-]+$)/i.test(f.cta_url))
    return { error: 'De link van de knop moet beginnen met https://, / (bijv. /sessions.html), mailto: (een e-mailadres) of tel:.' };
  if (f.image_path && !/^\/images\/[\w\-./ ]+$/i.test(f.image_path)) return { error: 'Foto-pad moet beginnen met /images/.' };
  // Foto's (hoofdfoto en foto naast de uitleg): data-URL (door de browser al
  // verkleind) of null om te verwijderen
  for (const key of ['image', 'body_image']) {
    if (body[key] === null) f[key] = null;
    else if (typeof body[key] === 'string') {
      const m = body[key].match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return { error: 'Ongeldige foto (gebruik JPG, PNG of WebP).' };
      f[key] = Buffer.from(m[2], 'base64');
      f[key + '_type'] = m[1];
      if (f[key].length > 5 * 1024 * 1024) return { error: 'Foto is te groot (max 5 MB).' };
    }
  }
  return { f };
}

async function saveHighlightRoute(req, res, id) {
  const { f, error } = parseHighlight(req.body || {});
  if (error) return res.status(400).json({ error });
  try {
    const row = await queries.saveHighlight(id, f);
    if (!row) return res.status(404).json({ error: 'Item niet gevonden.' });
    queries.auditLog({ ...actorOf(req), action: id ? 'highlight_updated' : 'highlight_created', target: `highlight:${row.id}`, detail: f.slug, ip: req.ip });
    res.status(id ? 200 : 201).json({ ok: true, id: row.id, slug: f.slug });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Er is al een item met dit webadres. Kies een andere titel of slug.' });
    throw e;
  }
}

router.post('/highlights', requireAdmin, (req, res) => saveHighlightRoute(req, res, null));
router.put('/highlights/:id', requireAdmin, (req, res) => saveHighlightRoute(req, res, parseInt(req.params.id, 10)));

router.delete('/highlights/:id', requireAdmin, async (req, res) => {
  const ok = await queries.deleteHighlight(parseInt(req.params.id, 10));
  if (!ok) return res.status(404).json({ error: 'Item niet gevonden.' });
  queries.auditLog({ ...actorOf(req), action: 'highlight_deleted', target: `highlight:${req.params.id}`, ip: req.ip });
  res.json({ ok: true });
});

// ─── GDPR ─────────────────────────────────────────────────────────────────────

// DELETE /api/admin/customers/:id - anonymise user PII (GDPR erasure)
router.delete('/customers/:id', requireAdmin, async (req, res) => {
  await queries.deleteUser(req.params.id);
  queries.auditLog({ ...actorOf(req), action: 'customer_deleted', target: `user:${req.params.id}`, detail: 'GDPR erasure', ip: req.ip });
  res.json({ ok: true });
});

// ─── Waitlist ─────────────────────────────────────────────────────────────────

router.get('/waitlist/:slotId', requireStaff('schedule'), async (req, res) => {
  const list = await queries.getWaitlistForSlot(req.params.slotId);
  res.json(list);
});

// ─── Staff management (admin only) ───────────────────────────────────────────

router.get('/staff', requireAdmin, async (req, res) => {
  const staff = await queries.getAllStaff();
  res.json(staff);
});

router.post('/staff', requireAdmin, async (req, res) => {
  const { name, password } = req.body;
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!name || !email || !password)
    return res.status(400).json({ error: 'name, email, and password are required' });
  if (String(password).length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters' });

  const existing = await queries.getStaffByEmail(email);
  if (existing) return res.status(409).json({ error: 'Email already in use' });

  const passwordHash = await bcrypt.hash(password, 12);
  const staff = await queries.createStaff(name, email, passwordHash);
  queries.auditLog({ ...actorOf(req), action: 'staff_created', target: `staff:${staff.id}`, detail: email, ip: req.ip });
  res.status(201).json(staff);
});

router.patch('/staff/:id', requireAdmin, async (req, res) => {
  const fields = {};
  for (const k of ['is_active', ...STAFF_PERM_KEYS.map(p => 'perm_' + p)])
    if (typeof req.body[k] === 'boolean') fields[k] = req.body[k];
  await queries.updateStaffPermissions(req.params.id, fields);
  queries.auditLog({ ...actorOf(req), action: fields.is_active === false ? 'staff_deactivated' : 'staff_updated', target: `staff:${req.params.id}`, ip: req.ip });
  res.json({ ok: true });
});

router.delete('/staff/:id', requireAdmin, async (req, res) => {
  const staff = await queries.getStaffById(req.params.id);
  if (!staff) return res.status(404).json({ error: 'Staff not found' });
  await queries.deleteStaff(req.params.id);
  queries.auditLog({ ...actorOf(req), action: 'staff_deleted', target: `staff:${req.params.id}`, detail: staff.email, ip: req.ip });
  res.json({ ok: true });
});

router.post('/staff/:id/reset-password', requireAdmin, async (req, res) => {
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'password is required' });
  if (String(password).length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters' });

  const passwordHash = await bcrypt.hash(password, 12);
  await queries.updateStaffPassword(req.params.id, passwordHash);
  queries.auditLog({ ...actorOf(req), action: 'staff_password_reset', target: `staff:${req.params.id}`, ip: req.ip });
  res.json({ ok: true });
});

router.post('/staff/change-own-password', requireStaff(null), async (req, res) => {
  if (!req.staff) return res.status(403).json({ error: 'Only staff members can change their own password' });

  const { old_password, new_password } = req.body;
  if (!old_password || !new_password)
    return res.status(400).json({ error: 'old_password and new_password are required' });
  if (String(new_password).length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters' });

  const staff = await queries.getStaffById(req.staff.staffId);
  if (!staff) return res.status(404).json({ error: 'Staff not found' });

  const valid = await bcrypt.compare(old_password, staff.password_hash);
  if (!valid) return res.status(401).json({ error: 'Current password is incorrect' });

  const passwordHash = await bcrypt.hash(new_password, 12);
  await queries.updateStaffPassword(staff.id, passwordHash);
  res.json({ ok: true });
});

// ─── Subscriptions: list, pause, resume (single + bulk) ────────────────────────

// GET /api/admin/subscriptions - list all subscriptions with user + plan info
router.get('/subscriptions', requireStaff('subscriptions'), async (req, res) => {
  const rows = await queries.getAllSubscriptions();
  res.json(rows);
});

// GET /api/admin/punch-passes - alle verkochte strippenkaarten met klantinfo
router.get('/punch-passes', requireStaff('subscriptions'), async (req, res) => {
  const rows = await queries.getAllPunchPasses();
  res.json(rows);
});

router.get('/gift-cards', requireStaff('giftcards'), async (req, res) => {
  const cards = await queries.getAllGiftCards();
  res.json(cards);
});

// GET /api/admin/punch-bundles - punch pass bundles (incl. inactive) for the editor
router.get('/punch-bundles', requireStaff('subscriptions'), async (req, res) => {
  const bundles = await queries.getAllPunchPassBundles();
  res.json(bundles);
});

// PUT /api/admin/punch-bundles/:id  { credits?, price_cents?, is_active? }
router.put('/punch-bundles/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid bundle id' });

  const credits    = req.body.credits !== undefined ? parseFloat(req.body.credits) : null;
  const priceCents = req.body.price_cents !== undefined ? parseInt(req.body.price_cents) : null;
  const isActive   = typeof req.body.is_active === 'boolean' ? req.body.is_active : null;
  if (credits !== null && !(credits > 0))
    return res.status(400).json({ error: 'Credits moeten boven 0 zijn.' });
  if (priceCents !== null && !(priceCents > 0))
    return res.status(400).json({ error: 'Prijs moet boven €0 zijn.' });

  const updated = await queries.updatePunchPassBundle(id, {
    name: null, credits, price_cents: priceCents, is_active: isActive,
  });
  if (!updated) return res.status(404).json({ error: 'Bundle not found' });

  queries.auditLog({ ...actorOf(req), action: 'punch_bundle_updated', target: `punch_bundle:${id}`, detail: `${updated.credits} credits, ${updated.price_cents} cents, active=${updated.is_active}`, ip: req.ip });
  res.json(updated);
});

// ─── Discount codes (kortingscodes) ──────────────────────────────────────

router.get('/discount-codes', requireStaff('discounts'), async (req, res) => {
  const codes = await queries.getAllDiscountCodes();
  res.json(codes);
});

router.post('/discount-codes', requireStaff('discounts'), async (req, res) => {
  const code = String(req.body.code || '').trim();
  if (!/^[A-Za-z0-9-]{3,30}$/.test(code))
    return res.status(400).json({ error: 'Code moet 3-30 tekens zijn (letters, cijfers, streepjes).' });

  const isPct = req.body.discount_type === 'pct';
  const value = parseInt(req.body.value);
  if (!(value > 0)) return res.status(400).json({ error: 'Vul een kortingswaarde boven 0 in.' });
  if (isPct && value > 100) return res.status(400).json({ error: 'Percentage kan maximaal 100 zijn.' });

  const appliesTo = ['booking', 'punch_pass', 'both'].includes(req.body.applies_to) ? req.body.applies_to : 'both';
  const maxUses = req.body.max_uses ? parseInt(req.body.max_uses) : null;
  if (maxUses !== null && !(maxUses > 0)) return res.status(400).json({ error: 'Max. gebruik moet boven 0 zijn.' });

  const existing = await queries.getDiscountCodeByCode(code);
  if (existing) return res.status(409).json({ error: 'Deze code bestaat al.' });

  const created = await queries.createDiscountCode({
    code,
    discount_pct:      isPct ? value : null,
    discount_cents:    isPct ? null : value * 100,
    applies_to:        appliesTo,
    valid_until:       req.body.valid_until || null,
    max_uses:          maxUses,
    once_per_customer: !!req.body.once_per_customer,
  });
  queries.auditLog({ ...actorOf(req), action: 'discount_code_created', target: `discount_code:${created.id}`, detail: created.code, ip: req.ip });
  res.status(201).json(created);
});

// PATCH /api/admin/discount-codes/:id  { is_active }
router.patch('/discount-codes/:id', requireStaff('discounts'), async (req, res) => {
  const updated = await queries.setDiscountCodeActive(parseInt(req.params.id), !!req.body.is_active);
  if (!updated) return res.status(404).json({ error: 'Code not found' });
  queries.auditLog({ ...actorOf(req), action: 'discount_code_updated', target: `discount_code:${updated.id}`, detail: `active=${updated.is_active}`, ip: req.ip });
  res.json(updated);
});

// Helper: build pause_collection payload for Stripe
function pausePayload(resumesAt) {
  const payload = { pause_collection: { behavior: 'void' } };
  if (resumesAt) {
    const ts = Math.floor(new Date(resumesAt).getTime() / 1000);
    if (Number.isFinite(ts) && ts > Math.floor(Date.now() / 1000)) {
      payload.pause_collection.resumes_at = ts;
    }
  }
  return payload;
}

// PATCH /api/admin/subscriptions/:id/pause  { resumes_at?: 'YYYY-MM-DD' }
// PATCH /api/admin/subscriptions/:id/credits  { credits } - saldo handmatig instellen
router.patch('/subscriptions/:id/credits', requireStaff('subscriptions'), async (req, res) => {
  const id = parseInt(req.params.id);
  // null/'' niet als 0 laten tellen: een leeg veld zou het saldo wissen
  const raw = req.body.credits;
  const credits = raw === null || raw === undefined || String(raw).trim() === '' ? NaN : Number(raw);
  if (!id) return res.status(400).json({ error: 'Ongeldig membership.' });
  if (!Number.isFinite(credits) || credits < 0 || credits > 100 || Math.round(credits * 2) !== credits * 2)
    return res.status(400).json({ error: 'Vul een aantal credits in van 0 tot 100, in hele of halve credits.' });
  const updated = await queries.setSubscriptionCredits(id, credits);
  if (!updated) return res.status(404).json({ error: 'Membership niet gevonden (of Unlimited, die heeft geen teller).' });
  queries.auditLog({ ...actorOf(req), action: 'subscription_credits_set', target: `subscription:${id}`, detail: `credits -> ${credits}`, ip: req.ip });
  res.json({ ok: true, credits_remaining: updated.credits_remaining });
});

router.patch('/subscriptions/:id/pause', requireStaff('subscriptions'), async (req, res) => {
  const sub = await queries.getSubscriptionById(req.params.id);
  if (!sub) return res.status(404).json({ error: 'Subscription not found' });
  if (!sub.stripe_subscription_id) return res.status(400).json({ error: 'Subscription is not linked to Stripe' });
  if (sub.status === 'paused')     return res.status(409).json({ error: 'Subscription already paused' });

  try {
    await stripe.subscriptions.update(sub.stripe_subscription_id, pausePayload(req.body.resumes_at));
    await queries.markSubscriptionPaused(sub.id, req.body.resumes_at || null);
    queries.auditLog({ ...actorOf(req), action: 'subscription_paused', target: `subscription:${sub.id}`, ip: req.ip });
    res.json({ ok: true, id: sub.id });
  } catch (err) {
    console.error('Stripe pause failed:', err.message);
    res.status(502).json({ error: 'Stripe pause failed', detail: err.message });
  }
});

// PATCH /api/admin/subscriptions/:id/resume
router.patch('/subscriptions/:id/resume', requireStaff('subscriptions'), async (req, res) => {
  const sub = await queries.getSubscriptionById(req.params.id);
  if (!sub) return res.status(404).json({ error: 'Subscription not found' });
  if (!sub.stripe_subscription_id) return res.status(400).json({ error: 'Subscription is not linked to Stripe' });
  if (sub.status !== 'paused')     return res.status(409).json({ error: 'Subscription is not paused' });

  try {
    await stripe.subscriptions.update(sub.stripe_subscription_id, { pause_collection: '' });
    await queries.markSubscriptionResumed(sub.id);
    queries.auditLog({ ...actorOf(req), action: 'subscription_resumed', target: `subscription:${sub.id}`, ip: req.ip });
    res.json({ ok: true, id: sub.id });
  } catch (err) {
    console.error('Stripe resume failed:', err.message);
    res.status(502).json({ error: 'Stripe resume failed', detail: err.message });
  }
});

// POST /api/admin/subscriptions/pause-all  { resumes_at?: 'YYYY-MM-DD' }
router.post('/subscriptions/pause-all', requireAdmin, async (req, res) => {
  const targets = await queries.listSubscriptionsByStatus(['active', 'past_due']);
  const payload = pausePayload(req.body.resumes_at);
  const results = { paused: [], failed: [] };

  for (const sub of targets) {
    try {
      await stripe.subscriptions.update(sub.stripe_subscription_id, payload);
      await queries.markSubscriptionPaused(sub.id, req.body.resumes_at || null);
      results.paused.push(sub.id);
    } catch (err) {
      console.error(`Pause failed for sub ${sub.id}:`, err.message);
      results.failed.push({ id: sub.id, error: err.message });
    }
  }
  queries.auditLog({ ...actorOf(req), action: 'subscriptions_paused_all', detail: `${results.paused.length} paused, ${results.failed.length} failed`, ip: req.ip });
  res.json({ ok: true, count: results.paused.length, ...results });
});

// POST /api/admin/subscriptions/resume-all
router.post('/subscriptions/resume-all', requireAdmin, async (req, res) => {
  const targets = await queries.listSubscriptionsByStatus(['paused']);
  const results = { resumed: [], failed: [] };

  for (const sub of targets) {
    try {
      await stripe.subscriptions.update(sub.stripe_subscription_id, { pause_collection: '' });
      await queries.markSubscriptionResumed(sub.id);
      results.resumed.push(sub.id);
    } catch (err) {
      console.error(`Resume failed for sub ${sub.id}:`, err.message);
      results.failed.push({ id: sub.id, error: err.message });
    }
  }
  queries.auditLog({ ...actorOf(req), action: 'subscriptions_resumed_all', detail: `${results.resumed.length} resumed, ${results.failed.length} failed`, ip: req.ip });
  res.json({ ok: true, count: results.resumed.length, ...results });
});


// ─── Walk-in booking flow ──────────────────────────────────────────────────

// POST /api/admin/walkin/find-or-create-user  { name, email }
router.post('/walkin/find-or-create-user', requireStaff('walkin'), async (req, res) => {
  const name  = String(req.body.name  || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!name || !email) return res.status(400).json({ error: 'name and email are required' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'invalid email' });

  const existing = await queries.getUserByEmail(email);
  if (existing) {
    return res.json({ user: { id: existing.id, name: existing.name, email: existing.email }, created: false });
  }
  const created = await queries.createGuestUser(name, email);
  res.json({ user: created, created: true });
});

// GET /api/admin/walkin/upcoming-slots
router.get('/walkin/upcoming-slots', requireStaff('walkin'), async (req, res) => {
  const slots = await queries.getUpcomingSlotsWithSpots();
  res.json(slots.filter(s => s.spots_left > 0));
});

// POST /api/admin/walkin/book
// body: { user_id, slot_id, group_size, payment_mode: 'free' | 'stripe_qr' }
router.post('/walkin/book', requireStaff('walkin'), async (req, res) => {
  const { user_id, slot_id, payment_mode } = req.body;
  // group_size valideren: een negatieve of niet-numerieke waarde zou via
  // SUM(group_size) alle capaciteitsberekeningen van het slot corrumperen.
  const group_size = parseInt(req.body.group_size);
  if (!user_id || !slot_id || !group_size) return res.status(400).json({ error: 'user_id, slot_id, group_size required' });
  if (!Number.isInteger(group_size) || group_size < 1 || group_size > 15)
    return res.status(400).json({ error: 'group_size must be between 1 and 15' });
  if (!['free', 'stripe_qr'].includes(payment_mode)) return res.status(400).json({ error: 'payment_mode must be free or stripe_qr' });

  // Fetch slot to know price
  const slot = await queries.getSlotById(slot_id);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });

  // Privéverhuur: price_cents is de totaalprijs, niet per persoon
  const totalCents = payment_mode === 'free' ? 0 : (slot.is_private ? slot.price_cents : slot.price_cents * group_size);
  // Gelijk aan de geldigheid van de Checkout-link (Stripe-minimum 30 min): wie
  // de link nog kan betalen, moet ook nog een plek hebben
  const holdMinutes = payment_mode === 'stripe_qr' ? 30 : 0;

  let booking;
  try {
    booking = await queries.createWalkinBookingWithHold(user_id, slot_id, group_size, totalCents, holdMinutes);
  } catch (err) {
    // Alleen onze eigen, voor de balie bedoelde meldingen (NO_CAPACITY e.d.)
    // doorgeven; databasefouten blijven in de log
    if (err.code === 'NO_CAPACITY' || err.code === 'NO_COMMUNITY')
      return res.status(400).json({ error: err.message, code: err.code });
    console.error('Walk-in booking error:', err.message);
    return res.status(500).json({ error: 'Boeking aanmaken mislukt.' });
  }

  queries.auditLog({ ...actorOf(req), action: 'walkin_booking_created', target: `booking:${booking.id}`, detail: `${payment_mode}, ${group_size}p, ${totalCents} cents`, ip: req.ip });

  // Free: booking is already confirmed - done
  if (payment_mode === 'free') {
    try {
      const fullBooking = await queries.getBookingById(booking.id);
      if (await queries.claimConfirmationSend(booking.id)) {
        try {
          await sendBookingConfirmation(fullBooking);
        } catch (e) {
          await queries.unclaimConfirmationSend(booking.id).catch(() => {});
          throw e;
        }
      }
    } catch (e) {
      console.error('Walk-in confirmation email failed (non-fatal):', e.message);
    }
    return res.json({ ok: true, booking_id: booking.id, status: 'confirmed', payment_mode: 'free' });
  }

  // Stripe QR: create a Checkout Session that the customer can pay on their phone
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        price_data: {
          currency: 'eur',
          product_data: { name: `Soki – ${slot.session_name || 'Session'}` },
          unit_amount: slot.price_cents,
        },
        quantity: slot.is_private ? 1 : group_size,
      }],
      success_url: (process.env.BASE_URL || 'http://localhost:3001') + '/payment-return?session_id={CHECKOUT_SESSION_ID}',
      cancel_url:  (process.env.BASE_URL || 'http://localhost:3001') + '/payment-return?cancelled=1',
      metadata: { booking_id: String(booking.id), walkin: '1' },
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60, // 30-min link expiry
    });
    // Store the checkout session id on the booking for polling
    await queries.updateBookingPayment(booking.id, session.id, 'pending');
    res.json({
      ok: true,
      booking_id: booking.id,
      status: 'pending',
      payment_mode: 'stripe_qr',
      checkout_url: session.url,
      hold_until: new Date(Date.now() + holdMinutes * 60 * 1000).toISOString(),
    });
  } catch (err) {
    console.error('Stripe checkout create failed:', err.message);
    return res.status(502).json({ error: 'Stripe checkout failed', detail: err.message });
  }
});

// GET /api/admin/walkin/booking/:id/status - polling for QR flow
router.get('/walkin/booking/:id/status', requireStaff('walkin'), async (req, res) => {
  const booking = await queries.getBookingBasic(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  res.json({
    id: booking.id,
    status: booking.status,                          // 'pending' | 'confirmed' | 'cancelled'
    payment_status: booking.stripe_payment_status,   // 'pending' | 'succeeded' | null
    hold_until: booking.hold_until,
    customer_name: booking.customer_name,
    session_name: booking.session_name,
  });
});


module.exports = router;
module.exports.requireAdmin = requireAdmin;
