/**
 * routes/auth.js
 * Customer authentication: register, login, profile.
 */

const express = require('express');
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const crypto  = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const { queries } = require('../db/database');
const { sendPasswordResetEmail, sendVerificationEmail } = require('../utils/email');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_change_me';

// ─── Middleware ───────────────────────────────────────────────────────────────

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  // Alleen klanttokens: admin-/stafftokens hebben geen userId en horen hier niet
  if (payload.type !== 'customer' || !payload.userId)
    return res.status(401).json({ error: 'Invalid or expired token' });
  try {
    // Revocation check: a password reset bumps token_version and kills old tokens
    const currentVersion = await queries.getUserTokenVersion(payload.userId);
    if (currentVersion === null || (payload.tv || 0) !== currentVersion)
      return res.status(401).json({ error: 'Session expired - please log in again' });
    req.user = payload;
    next();
  } catch (err) {
    next(err);
  }
}

// E-mail genormaliseerd opslaan/opzoeken: anders zijn "Tobias@x.nl" en
// "tobias@x.nl" twee verschillende accounts.
function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function signCustomerToken(user) {
  return jwt.sign(
    { userId: user.id, type: 'customer', tv: user.token_version || 0 },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

// ─── Routes ──────────────────────────────────────────────────────────────────

// POST /api/auth/register
router.post('/register', async (req, res) => {
  const { password } = req.body;
  const name  = String(req.body.name || '').trim();
  const email = normalizeEmail(req.body.email);
  if (!name || !email || !password)
    return res.status(400).json({ error: 'name, email and password are required' });
  if (name.length > 80)
    return res.status(400).json({ error: 'Naam is te lang (max 80 tekens). / Name is too long (max 80 characters).' });
  if (password.length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters' });

  if (await queries.getUserByEmail(email))
    return res.status(409).json({ error: 'An account with this email already exists' });

  const hash  = await bcrypt.hash(password, 12);
  const user  = await queries.createUser(name, email, hash);
  const token = signCustomerToken(user);

  // Marketing-opt-in (expliciet aangevinkt): vastleggen + direct aanmelden op
  // de Brevo-mailinglijst. Mag registratie nooit blokkeren.
  let marketingOptInAt = null;
  if (req.body.marketing_opt_in === true) {
    try {
      marketingOptInAt = await queries.setMarketingOptIn(user.id, true);
      const { subscribeToMarketingList } = require('../utils/email');
      await subscribeToMarketingList(email, name);
    } catch (err) {
      console.error('Marketing opt-in bij registratie (non-fatal):', err.message);
    }
  }

  // Verificatiecode versturen mag registratie of boeken nooit blokkeren
  try {
    await startEmailVerification(user.id, name, email);
  } catch (err) {
    console.error('Verification email failed (non-fatal):', err.message);
  }

  res.status(201).json({ token, user: { id: user.id, name, email, marketing_opt_in_at: marketingOptInAt } });
});

async function startEmailVerification(userId, name, email) {
  const code      = String(crypto.randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
  await queries.setVerifyCode(userId, code, expiresAt);
  await sendVerificationEmail({ name, email, code });
}

// POST /api/auth/verify-email - bevestig e-mailadres met 6-cijferige code
router.post('/verify-email', requireAuth, async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'code is required' });

  const ok = await queries.verifyEmailCode(req.user.userId, String(code).trim());
  if (!ok) return res.status(400).json({ error: 'Invalid or expired code' });

  // Openstaande e-mailwijziging (Google-account): de code is naar het nieuwe
  // adres gestuurd, dus die bevestigt meteen dat het adres van de klant is
  const user = await queries.getUserCredentials(req.user.userId);
  if (user && user.pending_email) {
    const applied = await queries.applyPendingEmail(user.id);
    if (applied && applied.conflict)
      return res.status(409).json({ error: 'Er bestaat al een account met dit e-mailadres. / An account with this email already exists.' });
    if (applied && applied.email) {
      if (user.marketing_opt_in_at) {
        try {
          const { subscribeToMarketingList, unsubscribeFromMarketingList } = require('../utils/email');
          await subscribeToMarketingList(applied.email, user.name);
          await unsubscribeFromMarketingList(user.email);
        } catch (err) {
          console.error('Brevo e-mailwissel (non-fatal):', err.message);
        }
      }
      queries.auditLog({ actor_type: 'customer', actor_id: user.id, action: 'email_changed', detail: `${user.email} -> ${applied.email}`, ip: req.ip });
      return res.json({ ok: true, email: applied.email });
    }
  }

  queries.auditLog({ actor_type: 'customer', actor_id: req.user.userId, action: 'email_verified', ip: req.ip });
  res.json({ ok: true });
});

// POST /api/auth/resend-verification
router.post('/resend-verification', requireAuth, async (req, res) => {
  const user = await queries.getUserById(req.user.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // Openstaande e-mailwijziging: de code hoort naar het níeuwe adres
  if (user.email_verified_at && !user.pending_email) return res.json({ ok: true, already_verified: true });

  try {
    await startEmailVerification(user.id, user.name, user.pending_email || user.email);
  } catch (err) {
    console.error('Verification email failed:', err.message);
    return res.status(502).json({ error: 'Could not send email - please try again later' });
  }
  res.json({ ok: true });
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { password } = req.body;
  const email = normalizeEmail(req.body.email);
  if (!email || !password)
    return res.status(400).json({ error: 'email and password are required' });

  const user = await queries.getUserByEmail(email);
  if (!user) {
    queries.auditLog({ actor_type: 'customer', actor_email: email, action: 'login_failed', detail: 'unknown email', ip: req.ip });
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  // Google-only accounts hebben geen wachtwoord-hash; bcrypt.compare(x, null) gooit
  const valid = user.password_hash ? await bcrypt.compare(password, user.password_hash) : false;
  if (!valid) {
    queries.auditLog({ actor_type: 'customer', actor_id: user.id, actor_email: email, action: 'login_failed', ip: req.ip });
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  const token = signCustomerToken(user);
  // waiver_signed_at/email_verified_at meegeven: de boekingsflow bewaart dit
  // user-object en zou zonder deze velden elke ingelogde klant opnieuw de
  // waiver laten tekenen.
  res.json({ token, user: {
    id: user.id, name: user.name, email: user.email,
    waiver_signed_at: user.waiver_signed_at || null,
    email_verified_at: user.email_verified_at || null,
    marketing_opt_in_at: user.marketing_opt_in_at || null,
    discount_pct: user.discount_pct || 0,
    is_volunteer: !!user.is_volunteer,
  } });
});

// GET /api/auth/me
router.get('/me', requireAuth, async (req, res) => {
  const user = await queries.getUserById(req.user.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

// POST /api/auth/google
router.post('/google', async (req, res) => {
  const { credential } = req.body;
  if (!credential) return res.status(400).json({ error: 'credential is required' });

  try {
    const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
    const ticket  = await googleClient.verifyIdToken({ idToken: credential, audience: process.env.GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    const { sub: googleId, name } = payload;
    const email = normalizeEmail(payload.email);

    // Zonder deze check kan iemand met een ongeverifieerd Google-adres het
    // account van de echte eigenaar van dat adres overnemen.
    if (payload.email_verified !== true)
      return res.status(401).json({ error: 'Google account email is not verified' });

    const user  = await queries.findOrCreateUserByGoogle(googleId, email, name);
    // Google heeft het e-mailadres al geverifieerd
    await queries.markEmailVerified(user.id);
    const token = signCustomerToken(user);
    res.json({ token, user: {
      id: user.id, name: user.name, email: user.email,
      waiver_signed_at: user.waiver_signed_at || null,
      email_verified_at: user.email_verified_at || new Date().toISOString(),
      marketing_opt_in_at: user.marketing_opt_in_at || null,
      discount_pct: user.discount_pct || 0,
      is_volunteer: !!user.is_volunteer,
    } });
  } catch (err) {
    console.error('Google auth error:', err.message);
    res.status(401).json({ error: 'Invalid Google credential' });
  }
});

// POST /api/auth/forgot-password
router.post('/forgot-password', async (req, res) => {
  const email = normalizeEmail(req.body.email);
  if (!email) return res.status(400).json({ error: 'email is required' });

  const user = await queries.getUserByEmail(email);
  // Always respond with success to prevent user enumeration
  if (!user) return res.json({ ok: true });

  const token     = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
  // Alleen de hash opslaan: een DB-lek geeft dan geen bruikbare resetlinks
  await queries.createPasswordResetToken(user.id, hashResetToken(token), expiresAt);

  try {
    await sendPasswordResetEmail({ name: user.name, email: user.email, token });
  } catch (err) {
    console.error('Reset email failed (non-fatal):', err.message);
  }

  res.json({ ok: true });
});

// POST /api/auth/reset-password
router.post('/reset-password', async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password)
    return res.status(400).json({ error: 'token and password are required' });
  if (password.length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters' });

  const record = await queries.getPasswordResetToken(hashResetToken(token));
  if (!record) return res.status(400).json({ error: 'Invalid or expired reset link' });

  const hash = await bcrypt.hash(password, 12);
  await queries.updateUserPassword(record.user_id, hash);
  await queries.deletePasswordResetToken(hashResetToken(token));
  queries.auditLog({ actor_type: 'customer', actor_id: record.user_id, action: 'password_reset', ip: req.ip });

  res.json({ ok: true });
});

// DELETE /api/auth/me - GDPR: delete own account (anonymises PII)
router.delete('/me', requireAuth, async (req, res) => {
  await queries.deleteUser(req.user.userId);
  queries.auditLog({ actor_type: 'customer', actor_id: req.user.userId, action: 'account_deleted', ip: req.ip });
  res.json({ ok: true });
});

// GET /api/auth/me/export - GDPR: export own data
router.get('/me/export', requireAuth, async (req, res) => {
  const data = await queries.getUserDataExport(req.user.userId);
  queries.auditLog({ actor_type: 'customer', actor_id: req.user.userId, action: 'data_export', ip: req.ip });
  res.setHeader('Content-Disposition', 'attachment; filename="my-soki-data.json"');
  res.json(data);
});

// PATCH /api/auth/me/email - e-mailadres wijzigen (bijv. tikfout herstellen)
// Wachtwoord-accounts bevestigen met hun huidige wachtwoord (een open sessie
// op andermans telefoon mag het adres niet stilletjes kunnen overnemen);
// Google-accounts zonder wachtwoord loggen via hun google_id, dus daar kan het
// direct. Het nieuwe adres moet opnieuw geverifieerd worden.
router.patch('/me/email', requireAuth, async (req, res) => {
  const newEmail = normalizeEmail(req.body.email);
  if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail))
    return res.status(400).json({ error: 'Vul een geldig e-mailadres in. / Please enter a valid email address.' });

  const user = await queries.getUserCredentials(req.user.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const oldEmail = user.email;
  if (newEmail === String(oldEmail).toLowerCase())
    return res.json({ ok: true, email: oldEmail });

  if (user.password_hash) {
    const valid = req.body.password ? await bcrypt.compare(String(req.body.password), user.password_hash) : false;
    if (!valid) return res.status(401).json({ error: 'Wachtwoord onjuist. / Incorrect password.' });
  }

  const existing = await queries.getUserByEmail(newEmail);
  if (existing && existing.id !== user.id)
    return res.status(409).json({ error: 'Er bestaat al een account met dit e-mailadres. / An account with this email already exists.' });

  if (!user.password_hash) {
    // Google-account: niets om de wijziging mee te bevestigen behalve het
    // nieuwe adres zelf. Pas na het invoeren van de code (naar het nieuwe
    // adres gestuurd) gaat de wijziging in; een gestolen sessietoken alleen
    // is zo niet genoeg om het account over te nemen.
    await queries.setPendingEmail(user.id, newEmail);
    try {
      await startEmailVerification(user.id, user.name, newEmail);
    } catch (err) {
      console.error('Verification email failed:', err.message);
      await queries.setPendingEmail(user.id, null);
      return res.status(502).json({ error: 'Kon geen bevestigingsmail sturen - probeer het later opnieuw. / Could not send the confirmation email - please try again later.' });
    }
    queries.auditLog({ actor_type: 'customer', actor_id: user.id, action: 'email_change_requested', detail: `${oldEmail} -> ${newEmail}`, ip: req.ip });
    return res.json({ ok: true, pending: true, email: oldEmail, pending_email: newEmail });
  }

  const updated = await queries.updateUserEmail(user.id, newEmail);
  if (!updated)
    return res.status(409).json({ error: 'Er bestaat al een account met dit e-mailadres. / An account with this email already exists.' });

  // Brevo-mailinglijst meeverhuizen bij actieve marketingtoestemming (non-fataal)
  if (user.marketing_opt_in_at) {
    try {
      const { subscribeToMarketingList, unsubscribeFromMarketingList } = require('../utils/email');
      await subscribeToMarketingList(newEmail, user.name);
      await unsubscribeFromMarketingList(oldEmail);
    } catch (err) {
      console.error('Brevo e-mailwissel (non-fatal):', err.message);
    }
  }

  // Verificatiecode naar het nieuwe adres (non-fataal; kan ook later opnieuw)
  try {
    await startEmailVerification(user.id, user.name, newEmail);
  } catch (err) {
    console.error('Verification email failed (non-fatal):', err.message);
  }

  queries.auditLog({ actor_type: 'customer', actor_id: user.id, action: 'email_changed', detail: `${oldEmail} -> ${newEmail}`, ip: req.ip });
  res.json({ ok: true, email: newEmail });
});

// POST /api/auth/me/marketing-consent - marketingmail aan-/uitzetten
// Zet de toestemming in de DB en synct direct met de Brevo-mailinglijst.
router.post('/me/marketing-consent', requireAuth, async (req, res) => {
  const optIn = req.body.opt_in === true;
  const user  = await queries.getUserById(req.user.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const optInAt = await queries.setMarketingOptIn(user.id, optIn);
  try {
    const { subscribeToMarketingList, unsubscribeFromMarketingList } = require('../utils/email');
    if (optIn) await subscribeToMarketingList(user.email, user.name);
    else       await unsubscribeFromMarketingList(user.email);
  } catch (err) {
    // DB is leidend; Brevo-sync mislukking alleen loggen
    console.error('Brevo marketing-sync (non-fatal):', err.message);
  }
  queries.auditLog({ actor_type: 'customer', actor_id: user.id, action: optIn ? 'marketing_opt_in' : 'marketing_opt_out', ip: req.ip });
  res.json({ ok: true, marketing_opt_in_at: optInAt });
});

// PATCH /api/auth/me/waiver - sign health waiver
router.patch('/me/waiver', requireAuth, async (req, res) => {
  await queries.signWaiver(req.user.userId);
  res.json({ ok: true });
});

module.exports = router;
module.exports.requireAuth = requireAuth;
