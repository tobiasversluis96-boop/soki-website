/**
 * account.js
 * Customer profile page: upcoming & past bookings.
 */

(function () {
  'use strict';

  // ─── i18n helper ──────────────────────────────────────────────────────────
  function t(key) {
    var lang = (typeof SOKI_LANG !== 'undefined') ? SOKI_LANG : 'en';
    var dict = (typeof SOKI_I18N !== 'undefined') ? (SOKI_I18N[lang] || SOKI_I18N['en']) : {};
    return (dict[key] !== undefined) ? dict[key] : key;
  }

  function locale() {
    return (typeof SOKI_LANG !== 'undefined' && SOKI_LANG === 'nl') ? 'nl-NL' : 'en-GB';
  }

  var token = localStorage.getItem('soki_token');

  function api(path, opts) {
    return fetch('/api' + path, Object.assign({
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    }, opts || {})).then(function (r) { return r.json(); });
  }

  function eur(cents) {
    return '€' + (cents / 100).toFixed(2).replace('.', ',');
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtDate(dateStr) {
    var p = dateStr.split('-').map(Number);
    return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString(locale(), {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    });
  }

  function personStr(n) {
    return n + ' ' + (n === 1 ? t('booking.person') : t('booking.persons'));
  }

  // Speciale editie (bijv. "Singles edition") achter de sessienaam
  function editionTag(b) {
    return b.edition
      ? ' <span style="font-weight:600;color:#B23A0F;font-size:0.85em;">✨ ' + esc(b.edition) + '</span>'
      : '';
  }

  function statusBadge(status) {
    var map = {
      confirmed: [t('account.status.confirmed'), 'confirmed'],
      pending:   [t('account.status.pending'),   'pending'],
      cancelled: [t('account.status.cancelled'), 'cancelled'],
    };
    var pair = map[status] || ['–', 'pending'];
    return '<span class="booking-status booking-status--' + pair[1] + '">' + pair[0] + '</span>';
  }

  function bookingCard(b, canCancel, isPast) {
    var cancelBtn = canCancel
      ? '<button class="btn btn--sm" style="background:#FFEBEE;color:#C62828;border:none;cursor:pointer;border-radius:100px;padding:6px 14px;font-size:12px;font-weight:700;font-family:inherit;margin-top:8px;" onclick="cancelBooking(' + b.id + ',\'' + b.date + '\',\'' + b.start_time + '\',' + b.total_cents + ',' + (Number(b.credits_used) || 0) + ',' + (Number(b.group_size) || 1) + ',' + ((b.status === 'confirmed' && !b.is_buyout && Number(b.group_size) > 1) ? 1 : 0) + ')">' + t('booking.cancel') + '</button>'
      : '';
    var qrBtn = (!isPast && b.status === 'confirmed')
      ? '<button class="btn btn--sm" style="background:rgba(217,77,26,0.08);color:#D94D1A;border:none;cursor:pointer;border-radius:100px;padding:6px 14px;font-size:12px;font-weight:700;font-family:inherit;margin-top:8px;" onclick="showQR(' + b.id + ')">QR</button>'
      : '';
    var bookAgainBtn = isPast && b.session_type_id
      ? '<a href="/booking?type=' + b.session_type_id + '" class="btn btn--sm" style="background:rgba(217,77,26,0.08);color:#D94D1A;border:none;cursor:pointer;border-radius:100px;padding:6px 14px;font-size:12px;font-weight:700;font-family:inherit;margin-top:8px;text-decoration:none;display:inline-block;">' + t('account.book.again') + '</a>'
      : '';
    return '<div class="history-item">' +
      '<div>' +
        '<div class="history-item__name">' + esc(b.session_name) + editionTag(b) + '</div>' +
        '<div class="history-item__meta">' +
          fmtDate(b.date) + ' · ' + b.start_time + '–' + b.end_time +
          ' · ' + personStr(b.party_size || b.group_size) + (b.is_buyout ? ' · ' + (typeof SOKI_LANG !== 'undefined' && SOKI_LANG === 'nl' ? 'privé sessie' : 'private session') : '') +
          (b.kantine_addon_cents > 0 ? ' · ' + t('account.kantine') : '') +
        '</div>' +
        statusBadge(b.status) +
        cancelBtn +
        qrBtn +
        bookAgainBtn +
      '</div>' +
      '<div class="history-item__right">' +
        '<div class="history-item__price">' + eur(b.total_cents) + '</div>' +
      '</div>' +
    '</div>';
  }

  function emptyState(msg, showCta) {
    return '<div style="padding:var(--space-lg) 0;color:var(--text-muted);">' +
      '<p style="margin-bottom:1.5rem;">' + msg + '</p>' +
      (showCta ? '<a href="/booking" class="btn btn--primary">' + t('account.empty.book') + '</a>' : '') +
      '</div>';
  }

  function postApi(path, body) {
    return fetch('/api' + path, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) { return r.json(); });
  }

  // E-mailadres wijzigen (bijv. tikfout zoals .clom herstellen). Wachtwoord-
  // accounts bevestigen met hun wachtwoord; het nieuwe adres krijgt direct
  // een verificatiecode.
  function initChangeEmail(user) {
    var link = document.getElementById('change-email-link');
    var form = document.getElementById('change-email-form');
    if (!link || !form) return;
    var isNl = (typeof SOKI_LANG !== 'undefined' ? SOKI_LANG : 'nl') === 'nl';

    link.textContent = isNl ? '✎ E-mailadres wijzigen' : '✎ Change email address';
    link.style.display = '';
    link.addEventListener('click', function (e) {
      e.preventDefault();
      form.style.display = form.style.display === 'none' ? 'block' : 'none';
    });

    form.innerHTML =
      '<label style="display:block;font-size:0.8rem;font-weight:600;margin-bottom:0.35rem;">' + (isNl ? 'Nieuw e-mailadres' : 'New email address') + '</label>' +
      '<input type="email" id="new-email-input" autocomplete="email" placeholder="' + (isNl ? 'jij@voorbeeld.nl' : 'you@example.com') + '" style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid rgba(74,28,12,0.2);border-radius:8px;font:inherit;font-size:14px;">' +
      (user.has_password
        ? '<label style="display:block;font-size:0.8rem;font-weight:600;margin:0.75rem 0 0.35rem;">' + (isNl ? 'Huidig wachtwoord (ter bevestiging)' : 'Current password (to confirm)') + '</label>' +
          '<input type="password" id="new-email-password" autocomplete="current-password" style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid rgba(74,28,12,0.2);border-radius:8px;font:inherit;font-size:14px;">'
        : '') +
      '<button class="btn btn--primary" id="new-email-save" style="margin-top:0.85rem;font-size:14px;padding:10px 24px;">' + (isNl ? 'Opslaan' : 'Save') + '</button>' +
      '<p id="new-email-msg" style="font-size:0.8rem;margin:0.6rem 0 0;min-height:18px;"></p>';

    if (typeof attachEmailCheck === 'function') attachEmailCheck(document.getElementById('new-email-input'));

    document.getElementById('new-email-save').addEventListener('click', function () {
      var btn = this;
      var msg = document.getElementById('new-email-msg');
      var body = { email: document.getElementById('new-email-input').value.trim() };
      var pw = document.getElementById('new-email-password');
      if (pw) body.password = pw.value;
      btn.disabled = true;
      msg.style.color = '';
      msg.textContent = isNl ? 'Opslaan…' : 'Saving…';
      api('/auth/me/email', { method: 'PATCH', body: JSON.stringify(body) }).then(function (res) {
        btn.disabled = false;
        if (res.error) { msg.style.color = '#C62828'; msg.textContent = res.error; return; }
        document.getElementById('account-email').textContent = res.email;
        msg.style.color = '#2E7D32';
        if (res.pending) {
          // Google-account: adres wijzigt pas na bevestiging van de code
          msg.textContent = isNl
            ? 'We hebben een bevestigingscode naar ' + res.pending_email + ' gestuurd. Vul die hieronder in; daarna wordt je e-mailadres gewijzigd.'
            : 'We sent a confirmation code to ' + res.pending_email + '. Enter it below and your email address will be changed.';
        } else {
          msg.textContent = isNl
            ? 'Gelukt! We hebben een verificatiecode naar je nieuwe adres gestuurd.'
            : 'Done! We sent a verification code to your new address.';
        }
        initVerifyBanner();
      }).catch(function () {
        btn.disabled = false;
        msg.style.color = '#C62828';
        msg.textContent = isNl ? 'Er ging iets mis - probeer het opnieuw.' : 'Something went wrong - please try again.';
      });
    });
  }

  function initVerifyBanner() {
    var banner = document.getElementById('verify-banner');
    var msg    = document.getElementById('verify-msg');
    banner.style.display = 'block';
    // Guard: kan tweemaal aangeroepen worden (bijv. na e-mailwijziging) -
    // listeners maar één keer binden
    if (banner.dataset.inited) return;
    banner.dataset.inited = '1';

    document.getElementById('verify-btn').addEventListener('click', function () {
      var code = document.getElementById('verify-code').value.trim();
      if (!code) return;
      postApi('/auth/verify-email', { code: code }).then(function (res) {
        if (res.error) { msg.style.color = '#C0392B'; msg.textContent = res.error && /bestaat al|already exists/.test(res.error) ? res.error : t('account.verify.err'); return; }
        // Bevestigde e-mailwijziging: nieuw adres tonen
        if (res.email) { var el = document.getElementById('account-email'); if (el) el.textContent = res.email; }
        msg.style.color = '#2E7D32';
        msg.textContent = t('account.verify.done');
        setTimeout(function () { banner.style.display = 'none'; }, 2500);
      });
    });

    document.getElementById('verify-resend').addEventListener('click', function (e) {
      e.preventDefault();
      postApi('/auth/resend-verification').then(function (res) {
        msg.style.color = res.error ? '#C0392B' : '#2E7D32';
        msg.textContent = res.error ? res.error : t('account.verify.sent');
      });
    });
  }

  function init() {
    if (!token) {
      document.getElementById('auth-gate').style.display = 'block';
      return;
    }

    api('/auth/me').then(function (user) {
      if (user.error || !user.id) {
        localStorage.removeItem('soki_token');
        document.getElementById('auth-gate').style.display = 'block';
        return;
      }

      document.getElementById('account-app').style.display = 'block';
      document.getElementById('account-name').textContent  = user.name;
      document.getElementById('account-email').textContent = user.email;

      if (!user.email_verified_at) initVerifyBanner();
      initChangeEmail(user);

      // Update nav with first name
      var navEl = document.getElementById('navAccount');
      if (navEl) { navEl.textContent = user.name.split(' ')[0]; navEl.style.display = ''; }

      api('/bookings').then(function (bookings) {
        // Sessiedatums zijn NL-tijd; toISOString (UTC) telt tussen middernacht
        // en ~02:00 NL de sessies van vandaag nog bij "gisteren"
        var now = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam' }).format(new Date());
        var pending  = bookings.filter(function (b) { return b.status === 'pending' && b.date >= now; });
        var upcoming = bookings.filter(function (b) { return b.date >= now && b.status === 'confirmed'; });
        var past     = bookings.filter(function (b) { return b.date < now || b.status === 'cancelled'; });

        // Pending / awaiting payment
        var pendingSection = document.getElementById('pending-section');
        if (pending.length) {
          pendingSection.style.display = '';
          // Update header with count
          var pendingH2 = pendingSection.querySelector('h2');
          if (pendingH2) pendingH2.textContent = t('pending.h2') + ' (' + pending.length + ')';
          document.getElementById('pending-bookings').innerHTML = pending.map(function(b) {
            var ageMs = b.created_at ? (Date.now() - new Date(b.created_at).getTime()) : 0;
            var expiringSoon = ageMs > 30 * 60 * 1000;
            var expiryBadge = expiringSoon
              ? '<span style="display:inline-block;background:#FFF3E0;color:#E65100;font-size:11px;font-weight:700;padding:2px 8px;border-radius:100px;text-transform:uppercase;letter-spacing:.04em;">Verloopt binnenkort</span>'
              : '';
            return '<div class="history-item" style="border-left:3px solid #F59E0B;padding-left:12px">' +
              '<div>' +
                '<div class="history-item__name">' + esc(b.session_name) + editionTag(b) + '</div>' +
                '<div class="history-item__meta">' +
                  fmtDate(b.date) + ' · ' + b.start_time + '–' + b.end_time +
                  ' · ' + personStr(b.party_size || b.group_size) + (b.is_buyout ? ' · ' + (typeof SOKI_LANG !== 'undefined' && SOKI_LANG === 'nl' ? 'privé sessie' : 'private session') : '') +
                  (b.kantine_addon_cents > 0 ? ' · ' + t('account.kantine') : '') +
                '</div>' +
                '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
                  statusBadge(b.status) +
                  expiryBadge +
                  '<a href="/booking?resume=' + b.id + '" class="btn btn--sm" style="background:#D94D1A;color:#fff;text-decoration:none;border-radius:100px;padding:8px 18px;font-size:13px;font-weight:700;font-family:inherit;display:inline-block">' + t('pending.cta') + '</a>' +
                '</div>' +
              '</div>' +
              '<div class="history-item__right"><div class="history-item__price">' + eur(b.total_cents) + '</div></div>' +
            '</div>';
          }).join('');
        } else {
          pendingSection.style.display = 'none';
        }

        document.getElementById('upcoming-bookings').innerHTML = upcoming.length
          ? upcoming.map(function(b) {
              var sessionDatetime = new Date(b.date + 'T' + b.start_time + ':00');
              var hoursUntil = (sessionDatetime - Date.now()) / 36e5;
              // Annuleren kan altijd vóór de sessie; binnen 24u zonder refund/credits terug
              return bookingCard(b, hoursUntil > 0);
            }).join('')
          : emptyState(t('account.empty.upcoming'), true);

        document.getElementById('past-bookings').innerHTML = past.length
          ? past.map(function(b) { return bookingCard(b, false, true); }).join('')
          : '<p style="color:var(--text-muted);">' + t('account.empty.past') + '</p>';
      });

      loadSubscription();
      loadPunchPasses();
      loadBuddies();
      initBuddySearch();
      loadWaitlist();
      // loadMilestones();  // Milestones tijdelijk uit - sectie staat verborgen in account.html
      renderMessages();
    });
  }

  // ─── Waitlist ────────────────────────────────────────────────────────────
  async function loadWaitlist() {
    try {
      const entries = await fetch('/api/waitlist', { headers: { Authorization: 'Bearer ' + token } }).then(function(r) { return r.json(); });
      var section = document.getElementById('waitlist-section');
      var list    = document.getElementById('waitlist-list');
      if (!entries || !entries.length) { section.style.display = 'none'; return; }
      section.style.display = 'block';
      list.innerHTML = entries.map(function(e) {
        var paid    = e.stripe_payment_status === 'paid';
        var claimed = !!e.claimed_booking_id;
        var payBadge = claimed
          ? '<span style="font-size:11px;background:#E8F5E9;color:#2E7D32;padding:2px 8px;border-radius:100px;font-weight:700;">Ingeboekt</span>'
          : paid
            ? '<span style="font-size:11px;background:#E8F5E9;color:#2E7D32;padding:2px 8px;border-radius:100px;font-weight:700;">Betaald</span>'
            : '<span style="font-size:11px;background:#FFF8E1;color:#F57F17;padding:2px 8px;border-radius:100px;font-weight:700;">Betaling in behandeling</span>';
        var leaveBtn = claimed
          ? ''
          : '<button onclick="leaveWaitlist(' + e.time_slot_id + ',' + paid + ')" style="background:none;border:1px solid rgba(0,0,0,0.2);border-radius:100px;padding:4px 12px;font-size:12px;cursor:pointer;">Verlaten</button>';
        return '<div style="display:flex;justify-content:space-between;align-items:center;padding:12px 0;border-bottom:1px solid rgba(0,0,0,0.07);">' +
          '<div>' +
            '<div style="font-weight:600;font-size:0.875rem;">' + esc(e.session_name) + '</div>' +
            '<div style="font-size:0.8rem;color:var(--text-muted);">' + esc(e.date) + ' \u00b7 ' + esc(e.start_time) + ' \u2013 ' + esc(e.end_time) + '</div>' +
            (e.total_cents ? '<div style="font-size:0.8rem;color:var(--text-muted);">\u20ac' + (e.total_cents / 100).toFixed(2) + ' \u00b7 ' + e.group_size + ' persoon/personen</div>' : '') +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;justify-content:flex-end;">' +
            '<span style="font-size:0.8rem;color:var(--terra);font-weight:700;">#' + e.queue_position + '</span>' +
            payBadge +
            leaveBtn +
          '</div>' +
        '</div>';
      }).join('');
    } catch(e) { /* silent */ }
  }

  window.leaveWaitlist = async function(slotId, isPaid) {
    var msg = isPaid
      ? 'Wachtlijst verlaten? Je betaling wordt teruggestort.'
      : 'Wachtlijst verlaten?';
    if (!confirm(msg)) return;
    const res = await fetch('/api/waitlist/' + slotId, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } }).then(function(r) { return r.json(); });
    if (res.error) { alert(res.error); return; }
    loadWaitlist();
  };

  // ─── Buddy's ─────────────────────────────────────────────────────────────
  function buddyRow(name, buttonsHtml, note) {
    return '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid rgba(0,0,0,0.07);">' +
      '<div><span style="font-weight:600;font-size:0.9rem;">' + esc(name) + '</span>' +
      (note ? '<span style="font-size:0.8rem;color:var(--text-muted);margin-left:8px;">' + note + '</span>' : '') +
      '</div><div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">' + buttonsHtml + '</div></div>';
  }

  function buddyBtn(label, onclick, danger) {
    return '<button onclick="' + onclick + '" style="background:' + (danger ? 'none' : 'rgba(217,77,26,0.08)') + ';color:' + (danger ? 'var(--text-muted,#8C7B6B)' : '#D94D1A') + ';border:' + (danger ? '1px solid rgba(0,0,0,0.15)' : 'none') + ';cursor:pointer;border-radius:100px;padding:5px 14px;font-size:12px;font-weight:700;font-family:inherit;">' + label + '</button>';
  }

  async function loadBuddies() {
    try {
      var data = await api('/buddies');
      if (!data || data.error) return;

      document.getElementById('buddy-incoming').innerHTML = data.incoming.map(function (b) {
        return buddyRow(b.name,
          buddyBtn(t('account.buddy.accept'), 'acceptBuddy(' + b.id + ')') +
          buddyBtn(t('account.buddy.decline'), 'removeBuddy(' + b.id + ',false)', true),
          t('account.buddy.wants'));
      }).join('');

      document.getElementById('buddy-list').innerHTML = data.buddies.length
        ? data.buddies.map(function (b) {
            return buddyRow(b.name, buddyBtn(t('account.buddy.remove'), 'removeBuddy(' + b.id + ',true)', true));
          }).join('')
        : '<p style="font-size:0.85rem;color:var(--text-muted);margin:0 0 10px;">' + t('account.buddy.none') + '</p>';

      document.getElementById('buddy-outgoing').innerHTML = data.outgoing.map(function (b) {
        return buddyRow(b.name, buddyBtn(t('account.buddy.cancelreq'), 'removeBuddy(' + b.id + ',false)', true), t('account.buddy.pending'));
      }).join('');
    } catch (e) { /* silent */ }
  }

  window.acceptBuddy = async function (id) {
    var res = await postApi('/buddies/' + id + '/accept');
    if (res.error) { alert(res.error); return; }
    loadBuddies();
  };

  window.removeBuddy = async function (id, isBuddy) {
    if (isBuddy && !confirm(t('account.buddy.removeconfirm'))) return;
    var res = await fetch('/api/buddies/' + id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } })
      .then(function (r) { return r.json(); });
    if (res.error) { alert(res.error); return; }
    loadBuddies();
  };

  window.addBuddy = async function (userId) {
    var res = await postApi('/buddies/request', { user_id: userId });
    if (res.error) { alert(res.error); return; }
    document.getElementById('buddy-results').innerHTML = '';
    document.getElementById('buddy-search').value = '';
    loadBuddies();
  };

  function initBuddySearch() {
    var input = document.getElementById('buddy-search');
    var resultsEl = document.getElementById('buddy-results');
    var timer = null;
    input.addEventListener('input', function () {
      clearTimeout(timer);
      var q = input.value.trim();
      if (q.length < 2) { resultsEl.innerHTML = ''; return; }
      timer = setTimeout(async function () {
        try {
          var results = await api('/buddies/search?q=' + encodeURIComponent(q));
          if (!Array.isArray(results)) return;
          resultsEl.innerHTML = results.length
            ? results.map(function (r) {
                var action = r.buddy_status === 'accepted'
                  ? '<span style="font-size:12px;color:var(--text-muted);">' + t('account.buddy.already') + '</span>'
                  : r.buddy_status === 'pending'
                    ? '<span style="font-size:12px;color:var(--text-muted);">' + t('account.buddy.pending') + '</span>'
                    : buddyBtn(t('account.buddy.add'), 'addBuddy(' + r.id + ')');
                return buddyRow(r.name, action);
              }).join('')
            : '<p style="font-size:0.85rem;color:var(--text-muted);margin:10px 0 0;">' + t('account.buddy.noresults') + '</p>';
        } catch (e) { /* silent */ }
      }, 300);
    });
  }

  // ─── Milestones ──────────────────────────────────────────────────────────

  async function loadMilestones() {
    try {
      var data = await fetch('/api/milestones', {
        headers: { Authorization: 'Bearer ' + token }
      }).then(function(r) { return r.json(); });

      if (data.error) return;

      // Visit count
      var countEl = document.getElementById('milestone-visit-count');
      if (countEl) countEl.textContent = data.total_visits;

      // Progress bar + next label
      var nextLabelEl = document.getElementById('milestone-next-label');
      var barWrap     = document.getElementById('milestone-progress-bar-wrap');
      var bar         = document.getElementById('milestone-progress-bar');

      if (data.next_milestone && nextLabelEl && barWrap && bar) {
        var next = data.next_milestone;
        var milestones = data.milestones || [];
        // Find previous milestone visits (the one just before next)
        var prevVisits = 0;
        for (var i = 0; i < milestones.length; i++) {
          if (milestones[i].visits < next.visits) prevVisits = milestones[i].visits;
        }
        var remaining = next.visits - data.total_visits;
        var lang = (typeof SOKI_LANG !== 'undefined') ? SOKI_LANG : 'en';
        var nextLabel = lang === 'nl'
          ? 'Nog ' + remaining + ' bezoek' + (remaining === 1 ? '' : 'en') + ' tot ' + next.label_nl + ' ' + next.emoji
          : remaining + ' visit' + (remaining === 1 ? '' : 's') + ' to go until ' + next.label_en + ' ' + next.emoji;
        nextLabelEl.textContent = nextLabel;

        var range    = next.visits - prevVisits;
        var progress = data.total_visits - prevVisits;
        var pct      = Math.min(100, Math.max(0, Math.round((progress / range) * 100)));
        barWrap.style.display = 'block';
        bar.style.width       = pct + '%';
      } else if (nextLabelEl) {
        var lang = (typeof SOKI_LANG !== 'undefined') ? SOKI_LANG : 'en';
        nextLabelEl.textContent = lang === 'nl' ? 'Je hebt alle mijlpalen bereikt!' : 'All milestones achieved!';
      }

      // Milestone list
      var listEl = document.getElementById('milestone-list');
      if (!listEl) return;

      var milestones = data.milestones || [];
      var claimed    = data.claimed || [];
      var lang       = (typeof SOKI_LANG !== 'undefined') ? SOKI_LANG : 'en';

      listEl.innerHTML = milestones.map(function(m) {
        var claimedEntry = null;
        for (var i = 0; i < claimed.length; i++) {
          if (claimed[i].milestone === m.visits) { claimedEntry = claimed[i]; break; }
        }

        var isAchieved = !!claimedEntry;
        var isCurrent  = !isAchieved && data.total_visits === m.visits;
        var isNext     = !isAchieved && !isCurrent && data.next_milestone && data.next_milestone.visits === m.visits;
        var isLocked   = !isAchieved && !isCurrent && !isNext;

        var bg, border, opacity;
        if (isAchieved)  { bg = '#F0FAF0'; border = '2px solid #4CAF50'; opacity = '1'; }
        else if (isCurrent){ bg = '#FFF3E0'; border = '2px solid #FF9800'; opacity = '1'; }
        else if (isNext)  { bg = 'rgba(217,77,26,0.04)'; border = '1.5px solid rgba(217,77,26,0.25)'; opacity = '1'; }
        else              { bg = 'rgba(0,0,0,0.02)'; border = '1.5px solid rgba(0,0,0,0.07)'; opacity = '0.55'; }

        var label  = lang === 'nl' ? m.label_nl  : m.label_en;
        var reward = lang === 'nl' ? m.reward_nl : m.reward_en;

        var statusBadgeHtml = '';
        if (isAchieved)  statusBadgeHtml = '<span style="background:#E8F5E9;color:#2E7D32;font-size:11px;font-weight:700;padding:2px 10px;border-radius:100px;text-transform:uppercase;letter-spacing:.04em;">' + t('account.milestones.claimed') + '</span>';
        else if (isCurrent) statusBadgeHtml = '<span style="background:#FFF3E0;color:#E65100;font-size:11px;font-weight:700;padding:2px 10px;border-radius:100px;text-transform:uppercase;letter-spacing:.04em;">' + (lang === 'nl' ? 'Zojuist behaald!' : 'Just achieved!') + '</span>';
        else if (isNext)  statusBadgeHtml = '<span style="background:rgba(217,77,26,0.1);color:#D94D1A;font-size:11px;font-weight:700;padding:2px 10px;border-radius:100px;text-transform:uppercase;letter-spacing:.04em;">' + t('account.milestones.next') + '</span>';
        else              statusBadgeHtml = '<span style="background:rgba(0,0,0,0.05);color:#999;font-size:11px;font-weight:700;padding:2px 10px;border-radius:100px;text-transform:uppercase;letter-spacing:.04em;">' + (m.visits - data.total_visits) + ' ' + t('account.milestones.locked') + '</span>';

        var promoHtml = '';
        if (isAchieved && claimedEntry && claimedEntry.promo_code) {
          promoHtml = '<div style="margin-top:10px;background:#fff;border:1.5px dashed #D94D1A;border-radius:10px;padding:10px 16px;display:inline-block;">' +
            '<span style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#999;">' + t('account.milestones.promo') + '</span> ' +
            '<span style="font-size:15px;font-weight:800;letter-spacing:.08em;color:#D94D1A;">' + claimedEntry.promo_code + '</span>' +
            '</div>';
        }

        var achievedDate = '';
        if (isAchieved && claimedEntry.achieved_at) {
          achievedDate = '<div style="font-size:11px;color:#999;margin-top:4px;">' +
            new Date(claimedEntry.achieved_at).toLocaleDateString(lang === 'nl' ? 'nl-NL' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) +
            '</div>';
        }

        return '<div style="display:flex;gap:16px;align-items:flex-start;background:' + bg + ';border:' + border + ';border-radius:16px;padding:18px 20px;margin-bottom:12px;opacity:' + opacity + ';">' +
          '<div style="font-size:2rem;line-height:1;flex-shrink:0;margin-top:2px;">' + m.emoji + '</div>' +
          '<div style="flex:1;min-width:0;">' +
            '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">' +
              '<span style="font-weight:700;font-size:1rem;color:var(--brown,#4A1C0C);">' + label + '</span>' +
              statusBadgeHtml +
            '</div>' +
            '<div style="font-size:12px;color:var(--text-muted,#8C7B6B);margin-bottom:4px;">' + (lang === 'nl' ? 'bij ' + m.visits + ' bezoeken' : 'at ' + m.visits + ' visits') + '</div>' +
            '<div style="font-size:13px;color:#555;">' + reward + '</div>' +
            achievedDate +
            promoHtml +
          '</div>' +
        '</div>';
      }).join('');

    } catch (e) { /* silent */ }
  }

  // ─── QR Code ────────────────────────────────────────────────────────────
  window.showQR = async function(bookingId) {
    var existingModal = document.getElementById('qr-modal');
    if (existingModal) existingModal.remove();

    var modal = document.createElement('div');
    modal.id = 'qr-modal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;';
    modal.innerHTML = '<div style="background:#fff;border-radius:24px;padding:2rem;max-width:320px;width:100%;text-align:center;">' +
      '<h3 style="margin:0 0 0.5rem;">QR-code</h3>' +
      '<p style="font-size:0.875rem;color:var(--text-muted);margin-bottom:1.5rem;">Boekingsnummer <strong>#' + bookingId + '</strong></p>' +
      '<canvas id="qr-canvas"></canvas>' +
      '<p style="font-size:0.8rem;color:var(--text-muted);margin-top:1rem;">Toon dit scherm bij de ingang.</p>' +
      '<button onclick="document.getElementById(\'qr-modal\').remove()" style="margin-top:1.5rem;width:100%;padding:12px;border-radius:100px;border:1.5px solid rgba(74,28,12,0.2);background:none;cursor:pointer;font-weight:600;">Sluiten</button>' +
    '</div>';
    document.body.appendChild(modal);

    // Close on backdrop click
    modal.addEventListener('click', function(e) {
      if (e.target === modal) modal.remove();
    });

    try {
      var data = await fetch('/api/bookings/' + bookingId + '/qr', {
        headers: { Authorization: 'Bearer ' + token }
      }).then(function(r) { return r.json(); });
      if (data.url && typeof QRCode !== 'undefined') {
        QRCode.toCanvas(document.getElementById('qr-canvas'), data.url, { width: 200, margin: 2 });
      } else {
        var canvas = document.getElementById('qr-canvas');
        if (canvas) canvas.outerHTML = '<p style="font-size:13px;color:var(--terra);">Boekingsnummer: #' + bookingId + '</p>';
      }
    } catch(e) {
      var canvas = document.getElementById('qr-canvas');
      if (canvas) canvas.outerHTML = '<p style="font-size:13px;color:var(--terra);">Boekingsnummer: #' + bookingId + '</p>';
    }
  };

  // ─── Subscription ──────────────────────────────────────────────────────────

  function loadSubscription() {
    fetch('/api/subscriptions/my', { headers: { 'Authorization': 'Bearer ' + token } })
      .then(function(r) { return r.json(); })
      .then(function(sub) {
        var el = document.getElementById('subscription-section');
        var isNL = (typeof SOKI_LANG !== 'undefined' ? SOKI_LANG : 'en') === 'nl';
        if (!sub) {
          el.innerHTML = '<div style="background:rgba(217,77,26,0.05);border:1.5px solid rgba(217,77,26,0.2);border-radius:16px;padding:24px;text-align:center;">' +
            '<h3 style="font-family:\'Barlow Condensed\',Arial,sans-serif;font-weight:700;text-transform:uppercase;font-size:20px;color:var(--brown,#4A1C0C);margin-bottom:8px;">' + (isNL ? 'Word member' : 'Become a member') + '</h3>' +
            '<p style="color:var(--text-muted,#8C7B6B);margin:0 auto 16px;max-width:42ch;font-size:14px;">' + (isNL ? 'Bespaar met een maandelijks membership vanaf \u20ac49/maand - of koop een Punch Pass: 10 credits, 1 jaar geldig, geen abonnement.' : 'Save with a monthly membership from \u20ac49/month - or get a Punch Pass: 10 credits, valid 1 year, no subscription.') + '</p>' +
            '<a href="/membership" class="btn btn--primary">' + (isNL ? 'Bekijk memberships & Punch Pass' : 'View memberships & Punch Pass') + '</a>' +
            '</div>';
          return;
        }

        var isUnlimited = sub.credits_per_month === null;
        var creditsHtml = isUnlimited
          ? '<span style="color:#2E7D32;font-weight:700;">' + (isNL ? 'Onbeperkt toegang' : 'Unlimited access') + '</span>'
          : '<span style="font-weight:700;font-size:18px;">' + (sub.credits_remaining || 0) + '</span> ' + (isNL ? 'credits over deze maand' : 'credits remaining this month');

        var cancelHtml = sub.cancel_at_period_end
          ? '<p style="color:#C62828;font-size:13px;margin-top:8px;">' + (isNL ? 'Stopt op ' : 'Cancels on ') + new Date(sub.ends_at || sub.current_period_end).toLocaleDateString(locale()) + '</p>'
          : '<button onclick="cancelSubscription()" class="btn btn--sm" style="background:#FFEBEE;color:#C62828;border:none;cursor:pointer;border-radius:100px;padding:6px 14px;font-size:12px;font-weight:700;font-family:inherit;margin-top:8px;">' + (isNL ? 'Membership opzeggen' : 'Cancel membership') + '</button>';

        el.innerHTML = '<div style="background:#fff;border:1.5px solid rgba(217,77,26,0.2);border-radius:16px;padding:24px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px;">' +
            '<div>' +
              '<span style="background:var(--terra,#D94D1A);color:#fff;border-radius:100px;padding:3px 12px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;">' + esc(sub.plan_name) + '</span>' +
              '<div style="margin-top:12px;font-size:15px;">' + creditsHtml + '</div>' +
              (!isUnlimited && sub.credits_reset_at ? '<div style="font-size:12px;color:var(--text-muted,#8C7B6B);margin-top:4px;">' + (isNL ? 'Reset op ' : 'Resets on ') + new Date(sub.credits_reset_at).toLocaleDateString(locale()) + '</div>' : '') +
            '</div>' +
          '</div>' +
          cancelHtml +
          '</div>';
      });
  }

  // ─── Punch passes (strippenkaart) ──────────────────────────────────────────

  function loadPunchPasses() {
    var el = document.getElementById('punchpass-section');
    if (!el) return;
    fetch('/api/punch-passes/my', { headers: { 'Authorization': 'Bearer ' + token } })
      .then(function(r) { return r.json(); })
      .then(function(passes) {
        var isNL = (typeof SOKI_LANG !== 'undefined' ? SOKI_LANG : 'en') === 'nl';
        var justBought = new URLSearchParams(location.search).get('pp') === 'success';
        var active = (passes || []).filter(function(p) {
          return Number(p.credits_remaining) > 0 && new Date(p.expires_at) > new Date();
        });
        if (!active.length) {
          // Betaling kan nog onderweg zijn (webhook): korte melding tonen na terugkeer uit checkout
          el.innerHTML = justBought
            ? '<div style="background:#E8F5E9;border:1.5px solid #A5D6A7;border-radius:16px;padding:20px;margin-bottom:12px;font-size:14px;color:#2E7D32;">' +
              (isNL ? 'Bedankt voor je aankoop! Je credits worden binnen enkele minuten bijgeschreven - ververs de pagina zo nog even.' : 'Thanks for your purchase! Your credits will appear within a few minutes - refresh the page shortly.') +
              '</div>'
            : '';
          return;
        }
        el.innerHTML = active.map(function(p) {
          return '<div style="background:#fff;border:1.5px solid rgba(217,77,26,0.2);border-radius:16px;padding:24px;margin-bottom:12px;">' +
            '<span style="background:var(--brown,#4A1C0C);color:#fff;border-radius:100px;padding:3px 12px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;">' + esc(p.bundle_name) + '</span>' +
            '<div style="margin-top:12px;font-size:15px;"><span style="font-weight:700;font-size:18px;">' + Number(p.credits_remaining) + '</span> ' + (isNL ? 'credits over' : 'credits remaining') + '</div>' +
            '<div style="font-size:12px;color:var(--text-muted,#8C7B6B);margin-top:4px;">' + (isNL ? 'Geldig tot ' : 'Valid until ') + new Date(p.expires_at).toLocaleDateString(locale()) + '</div>' +
            '</div>';
        }).join('');
      })
      .catch(function() {});
  }

  window.cancelSubscription = function() {
    var isNL = (typeof SOKI_LANG !== 'undefined' ? SOKI_LANG : 'en') === 'nl';
    if (!confirm(isNL
      ? 'Weet je zeker dat je je membership wilt opzeggen? Je houdt toegang tot het einde van de betaalperiode. Binnen de eerste 3 maanden geldt de minimale looptijd: je membership loopt dan door tot het einde van maand 3.'
      : 'Are you sure you want to cancel your membership? You will keep access until the end of the billing period. Within the first 3 months the minimum term applies: your membership then runs until the end of month 3.')) return;
    fetch('/api/subscriptions/cancel', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token },
    }).then(function(r) { return r.json(); }).then(function(res) {
      if (res.error) { alert(res.error); return; }
      if (res.ends_at) {
        var d = new Date(res.ends_at).toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' });
        var msg = isNL ? 'Je membership is opgezegd en loopt tot ' + d + '.' : 'Your membership has been cancelled and runs until ' + d + '.';
        var dropped = res.cancelled_bookings || [];
        if (dropped.length) {
          msg += isNL
            ? '\n\nDeze sessie(s) vielen na de einddatum en zijn geannuleerd (eventuele credits zijn teruggezet):\n'
            : '\n\nThese session(s) were after the end date and have been cancelled (any credits have been restored):\n';
          msg += dropped.map(function (b) { return '- ' + b.session_name + ' ' + b.date + ' ' + b.start_time; }).join('\n');
        }
        alert(msg);
      }
      loadSubscription();
      if ((res.cancelled_bookings || []).length && typeof loadBookings === 'function') loadBookings();
    });
  };

  // ─── Messages ─────────────────────────────────────────────────────────────

  function fmtDateTime(iso) {
    return new Date(iso).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function renderMessages() {
    fetch('/api/messages', { headers: { 'Authorization': 'Bearer ' + token } })
      .then(function(r) { return r.json(); })
      .then(function(msgs) {
        var el = document.getElementById('messages-list');
        if (!msgs.length) {
          el.innerHTML = '<p style="color:var(--text-muted,#8C7B6B);font-size:14px;">' + t('account.messages.empty') + '</p>';
          return;
        }
        el.innerHTML = msgs.map(function(m) {
          var replies = (m.replies || []).map(function(r) {
            return '<div style="margin-top:10px;padding:12px 14px;border-radius:10px;background:' +
              (r.from_admin ? 'rgba(217,77,26,0.06)' : '#F8F4F0') + ';border-left:3px solid ' +
              (r.from_admin ? '#D94D1A' : '#C4A882') + ';">' +
              '<div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:' +
              (r.from_admin ? '#D94D1A' : '#8C7B6B') + ';margin-bottom:4px;">' +
              (r.from_admin ? 'Soki team' : 'You') + ' · ' + fmtDateTime(r.created_at) + '</div>' +
              '<div style="font-size:14px;white-space:pre-wrap;">' + esc(r.body) + '</div></div>';
          }).join('');
          return '<div style="background:#fff;border:1px solid var(--border-color,#E8D5BF);border-radius:14px;padding:20px;margin-bottom:12px;">' +
            '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">' +
              '<div><div style="font-weight:700;font-size:15px;color:var(--brown,#4A1C0C);">' + esc(m.subject) + '</div>' +
              '<div style="font-size:12px;color:var(--text-muted,#8C7B6B);margin-top:2px;">' + fmtDateTime(m.created_at) + '</div></div>' +
            '</div>' +
            '<div style="margin-top:10px;font-size:14px;white-space:pre-wrap;">' + esc(m.body) + '</div>' +
            (replies ? '<div>' + replies + '</div>' : '') +
            '</div>';
        }).join('');
      });
  }

  document.getElementById('msg-send-btn').addEventListener('click', function() {
    var subject = document.getElementById('msg-subject').value.trim();
    var body    = document.getElementById('msg-body').value.trim();
    var errEl   = document.getElementById('msg-error');
    errEl.style.display = 'none';
    if (!subject) { errEl.textContent = t('account.messages.err.subject'); errEl.style.display = 'block'; return; }
    if (!body)    { errEl.textContent = t('account.messages.err.body'); errEl.style.display = 'block'; return; }

    var btn = document.getElementById('msg-send-btn');
    btn.disabled = true;
    btn.textContent = t('account.messages.sending');

    fetch('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body: JSON.stringify({ subject: subject, body: body }),
    }).then(function(r) { return r.json(); }).then(function(res) {
      btn.disabled = false;
      btn.textContent = t('account.messages.submit');
      if (res.error) { errEl.textContent = res.error; errEl.style.display = 'block'; return; }
      document.getElementById('msg-subject').value = '';
      document.getElementById('msg-body').value = '';
      renderMessages();
    });
  });

  document.getElementById('logout-btn').addEventListener('click', function () {
    localStorage.removeItem('soki_token');
    window.location.href = '/';
  });

  document.getElementById('export-data-btn').addEventListener('click', async function () {
    const token = localStorage.getItem('soki_token');
    const res = await fetch('/api/auth/me/export', { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) { document.getElementById('gdpr-msg').textContent = 'Export failed. Please try again.'; return; }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'my-soki-data.json'; a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById('delete-account-btn').addEventListener('click', async function () {
    const msg = document.getElementById('gdpr-msg');
    if (!confirm('This will permanently delete your personal data. Booking history is retained for financial compliance. Continue?')) return;
    const token = localStorage.getItem('soki_token');
    const res = await fetch('/api/auth/me', { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) { msg.textContent = 'Deletion failed. Please contact us at hello@sokisocialsauna.nl'; msg.style.color = '#C62828'; return; }
    localStorage.removeItem('soki_token');
    window.location.href = '/';
  });

  init();

  // Cancel booking
  var cancelConfirmId = null;
  var cancelGroupSize = 1;
  var cancelFullText = '';
  window.cancelBooking = function(id, date, startTime, totalCents, creditsUsed, groupSize, partialOk) {
    cancelConfirmId = id;
    cancelGroupSize = groupSize || 1;
    var isNL = (typeof SOKI_LANG !== 'undefined' ? SOKI_LANG : 'en') === 'nl';
    var body = document.getElementById('cancel-modal-body');
    // Groepsboeking: kiezen voor hoeveel personen je annuleert
    var wrap = document.getElementById('cancel-persons-wrap');
    var sel  = document.getElementById('cancel-persons');
    if (partialOk && cancelGroupSize > 1) {
      document.getElementById('cancel-persons-label').textContent = isNL ? 'Voor hoeveel personen wil je annuleren?' : 'How many people do you want to cancel for?';
      var opts = '';
      for (var i = 1; i < cancelGroupSize; i++)
        opts += '<option value="' + i + '">' + i + ' ' + (i === 1 ? (isNL ? 'persoon' : 'person') : (isNL ? 'personen' : 'people')) + (isNL ? ' (rest blijft geboekt)' : ' (rest stays booked)') + '</option>';
      opts += '<option value="' + cancelGroupSize + '" selected>' + (isNL ? 'Hele boeking (' + cancelGroupSize + ' personen)' : 'Whole booking (' + cancelGroupSize + ' people)') + '</option>';
      sel.innerHTML = opts;
      sel.onchange = function () { updateCancelPreview(); };
      wrap.style.display = 'block';
    } else {
      wrap.style.display = 'none';
      sel.innerHTML = '';
    }
    if (body && date && startTime) {
      var sessionDt = new Date(date + 'T' + startTime + ':00');
      var hoursUntil = (sessionDt - Date.now()) / 36e5;
      var refundPct = hoursUntil >= 48 ? 100 : (hoursUntil >= 24 ? 50 : 0);
      var refundAmt = totalCents > 0
        ? Math.floor(totalCents * refundPct / 100)
        : 0;
      var refundLine;
      if (creditsUsed > 0) {
        if (hoursUntil < 24) {
          refundLine = isNL ? 'Deze sessie is binnen 24 uur. Je kunt annuleren, maar je credits krijg je niet terug.'
                            : 'This session is within 24 hours. You can cancel, but your credits will not be returned.';
        } else {
          refundLine = isNL ? 'Je credits worden teruggestort.'
                            : 'Your credits will be restored.';
        }
      } else if (totalCents > 0 && refundPct === 0) {
        refundLine = isNL ? 'Deze sessie is binnen 24 uur. Je kunt annuleren, maar je krijgt geen geld terug.'
                          : 'This session is within 24 hours. You can cancel, but you will not receive a refund.';
      } else if (totalCents === 0) {
        refundLine = isNL ? 'Deze boeking was gratis, dus er is niets terug te betalen.'
                          : 'This booking was free, so there is nothing to refund.';
      } else if (refundPct === 100) {
        refundLine = isNL ? ('Je krijgt het volledige bedrag terug (' + eur(refundAmt) + ').')
                          : ('You will receive a full refund (' + eur(refundAmt) + ').');
      } else {
        refundLine = isNL ? ('Deze sessie is binnen 48 uur, dus je krijgt 50% terug (' + eur(refundAmt) + ' van de ' + eur(totalCents) + ').')
                          : ('This session is within 48 hours, so you get 50% back (' + eur(refundAmt) + ' of ' + eur(totalCents) + ').');
      }
      body.textContent = refundLine;
      cancelFullText = refundLine;
    }
    document.getElementById('cancel-modal').style.display = 'flex';
  };

  function selectedCancelPersons() {
    var sel = document.getElementById('cancel-persons');
    var n = sel && sel.value ? parseInt(sel.value, 10) : cancelGroupSize;
    return n > 0 && n < cancelGroupSize ? n : null;
  }

  // Uitleg bij een deelannulering: bedragen komen van de server (zelfde regels)
  function updateCancelPreview() {
    var body = document.getElementById('cancel-modal-body');
    var isNL = (typeof SOKI_LANG !== 'undefined' ? SOKI_LANG : 'en') === 'nl';
    var n = selectedCancelPersons();
    if (!n) { body.textContent = cancelFullText; return; }
    body.textContent = isNL ? 'Berekenen…' : 'Calculating…';
    var id = cancelConfirmId;
    fetch('/api/bookings/' + id + '/cancel-preview?persons=' + n, {
      headers: { 'Authorization': 'Bearer ' + localStorage.getItem('soki_token') },
    }).then(function (r) { return r.json(); }).then(function (p) {
      if (id !== cancelConfirmId || n !== selectedCancelPersons()) return;
      if (p.error) { body.textContent = p.error; return; }
      var who = n + ' ' + (n === 1 ? (isNL ? 'persoon' : 'person') : (isNL ? 'personen' : 'people'));
      var rest = cancelGroupSize - n;
      var txt = isNL
        ? 'Je annuleert voor ' + who + '. Je boeking blijft staan voor ' + rest + (rest === 1 ? ' persoon' : ' personen') + '. '
        : 'You cancel for ' + who + '. Your booking stays for ' + rest + (rest === 1 ? ' person' : ' people') + '. ';
      var back = (p.stripe_refund_cents || 0) + (p.gift_refund_cents || 0);
      if (back > 0) {
        txt += isNL ? 'Je krijgt ' + eur(back) + ' terug (' + p.pct + '%)' : 'You get ' + eur(back) + ' back (' + p.pct + '%)';
        if (p.kantine_refund_cents > 0) txt += isNL ? ', inclusief ' + eur(p.kantine_refund_cents) + ' voor het Kantine-diner' : ', including ' + eur(p.kantine_refund_cents) + ' for the Kantine dinner';
        if (p.gift_refund_cents > 0) txt += isNL ? ' (' + eur(p.gift_refund_cents) + ' op je cadeaubon)' : ' (' + eur(p.gift_refund_cents) + ' on your gift card)';
        txt += '.';
      } else if (p.value_cents > 0) {
        txt += isNL ? 'Deze sessie is binnen 24 uur, dus je krijgt hiervoor geen geld terug.' : 'This session is within 24 hours, so there is no refund for this.';
      } else {
        txt += isNL ? 'Er is niets terug te betalen.' : 'There is nothing to refund.';
      }
      body.textContent = txt;
    }).catch(function () { body.textContent = cancelFullText; });
  }

  document.getElementById('cancel-modal-no').addEventListener('click', function() {
    document.getElementById('cancel-modal').style.display = 'none';
    cancelConfirmId = null;
  });

  document.getElementById('cancel-modal-yes').addEventListener('click', async function() {
    if (!cancelConfirmId) return;
    var btn = document.getElementById('cancel-modal-yes');
    btn.disabled = true;
    var token = localStorage.getItem('soki_token');
    var partialN = selectedCancelPersons();
    var res = await fetch('/api/bookings/' + cancelConfirmId + '/cancel', {
      method: 'PATCH',
      headers: partialN ? { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' } : { 'Authorization': 'Bearer ' + token },
      body: partialN ? JSON.stringify({ persons: partialN }) : undefined,
    }).then(function(r) { return r.json(); }).catch(function () { return { error: 'Er ging iets mis. / Something went wrong.' }; });
    btn.disabled = false;
    document.getElementById('cancel-modal').style.display = 'none';
    cancelConfirmId = null;
    if (res.error) {
      document.getElementById('cancel-error').textContent = res.error;
      document.getElementById('cancel-error').style.display = 'block';
      setTimeout(function() { document.getElementById('cancel-error').style.display = 'none'; }, 5000);
    } else {
      // Success toast with refund detail
      var isNL = (typeof SOKI_LANG !== 'undefined' ? SOKI_LANG : 'en') === 'nl';
      var toast = document.getElementById('cancel-error');
      var msg;
      if (res.partial) {
        var pw = res.persons + ' ' + (res.persons === 1 ? (isNL ? 'persoon' : 'person') : (isNL ? 'personen' : 'people'));
        msg = isNL ? (pw + ' geannuleerd, je boeking staat nu op ' + res.group_size + '.') : (pw + ' cancelled, your booking is now for ' + res.group_size + '.');
        if (res.refund_amount_cents > 0) msg += isNL ? (' ' + eur(res.refund_amount_cents) + ' wordt terugbetaald.') : (' ' + eur(res.refund_amount_cents) + ' will be refunded.');
      } else if (res.refunded && res.refund_amount_cents > 0) {
        msg = isNL
          ? ('Boeking geannuleerd. ' + eur(res.refund_amount_cents) + ' wordt terugbetaald (' + res.refund_pct + '%).')
          : ('Booking cancelled. ' + eur(res.refund_amount_cents) + ' will be refunded (' + res.refund_pct + '%).');
      } else if (res.payment_processing) {
        msg = isNL
          ? 'Boeking geannuleerd. Je betaling is nog in verwerking; zodra die binnen is, wordt het bedrag automatisch terugbetaald.'
          : 'Booking cancelled. Your payment is still processing; once it has been received it will be refunded automatically.';
      } else if (res.credits_restored > 0) {
        msg = isNL ? 'Boeking geannuleerd. Je credits zijn teruggestort.' : 'Booking cancelled. Your credits have been restored.';
      } else if (res.credits_lost) {
        msg = isNL
          ? 'Boeking geannuleerd. De gebruikte credits konden niet worden teruggezet: ze kwamen uit een vorige maand of je membership is inmiddels beëindigd.'
          : 'Booking cancelled. The credits used could not be restored: they were from a previous month or your membership has since ended.';
      } else {
        msg = isNL ? 'Boeking geannuleerd.' : 'Booking cancelled.';
      }
      if (Number(res.gift_restored_cents) > 0) {
        msg += isNL
          ? (' ' + eur(res.gift_restored_cents) + ' is teruggezet op je cadeaubon.')
          : (' ' + eur(res.gift_restored_cents) + ' has been returned to your gift card.');
      }
      toast.textContent = msg;
      toast.style.background = '#2E7D32';
      toast.style.display = 'block';
      setTimeout(function() {
        toast.style.display = 'none';
        toast.style.background = '#C62828';
      }, 6000);
      init(); // reload bookings
    }
  });
})();
