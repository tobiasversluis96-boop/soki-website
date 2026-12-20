/**
 * booking.js
 * 6-step Soki booking flow.
 * Handles URL ?type=X pre-selection and Google Calendar confirmation.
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

  // ─── State ────────────────────────────────────────────────────────────────
  var state = {
    step:          1,
    sessionType:   null,
    slot:          null,
    groupSize:     1,
    token:         localStorage.getItem('soki_token') || null,
    user:          null,
    bookingId:     null,
    totalCents:    null,
    cotenantCents: 0,
    kantineAddon:  false,
    communityRate: false,
    buyout:        false, // hele sessie privé (groep > 7, slot nog leeg)
    stripe:         null,
    stripeElements: null,
    clientSecret:   null,
    paymentIntentId: null,
    promoCode:      null,
    buddySlots:     {},
  };

  // ─── Helpers ──────────────────────────────────────────────────────────────
  function api(path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
    return fetch('/api' + path, Object.assign({ headers: headers }, opts)).then(function (r) {
      return r.json().catch(function () {
        return { error: t(r.status === 429 ? 'booking.error.ratelimit' : 'booking.error.server') };
      });
    }).catch(function () {
      return { error: t('booking.error.server') };
    });
  }

  var MAX_GROUP = 7;
  function L(nl, en) { return (typeof SOKI_LANG !== 'undefined' && SOKI_LANG === 'nl') ? nl : en; }

  function perPersonCents() {
    return (state.slot && state.slot.price_cents !== undefined && state.slot.price_cents !== null)
      ? state.slot.price_cents : (state.sessionType ? state.sessionType.price_cents : 0);
  }
  // Hele sessie privé: alleen bij betaalde gewone sessies met meer plekken dan
  // het maximum per boeking, en alleen zolang er nog niemand geboekt heeft
  function canBuyout() {
    var s = state.slot;
    if (!s || s.is_private || s.is_custom || (state.sessionType && state.sessionType.is_custom)) return false;
    var cap = s.capacity || 0;
    return perPersonCents() > 0 && cap > MAX_GROUP && s.spots_left >= cap;
  }
  function buyoutCents() {
    return perPersonCents() * (state.slot ? state.slot.capacity : 0);
  }

  function eur(cents) {
    return '€' + (cents / 100).toFixed(2).replace('.', ',');
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Slot, groepsgrootte of promo gewijzigd → oude boeking/intent is ongeldig,
  // anders wordt straks het verkeerde bedrag afgerekend.
  function resetBookingState() {
    state.bookingId       = null;
    state.totalCents      = null;
    state.cotenantCents   = 0;
    state.clientSecret    = null;
    state.paymentIntentId = null;
    state.promoCode       = null;
    state.memberCombi     = null;
    state.creditPartial   = null;
  }

  // Community Rate is gekozen én (nog steeds) geldig voor dit slot/deze groep
  function communityActive() {
    return !!(state.communityRate && state.slot && state.slot.community_available
      && state.slot.community_price_cents != null && state.groupSize === 1);
  }

  // Combi-deal Kantine geldt alleen bij betaalde losse sessies
  function kantineApplies() {
    if (!state.slot || state.slot.is_private || state.slot.is_custom) return false;
    var perPerson = (state.slot.price_cents !== undefined && state.slot.price_cents !== null) ? state.slot.price_cents : (state.sessionType ? state.sessionType.price_cents : 0);
    return perPerson > 0;
  }

  function kantineCents() {
    // Huurders (accounts met huurderskorting) betalen €10 p.p., anderen €12
    var pp = (state.user && Number(state.user.discount_pct) > 0) ? 1000 : 1200;
    return (state.kantineAddon && kantineApplies()) ? pp * state.groupSize : 0;
  }

  function fmtDate(dateStr) {
    var parts = dateStr.split('-').map(Number);
    var dt = new Date(parts[0], parts[1] - 1, parts[2]);
    return dt.toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' });
  }


  function setProgress(n) {
    document.getElementById('progress-fill').style.width = (n / 6 * 100) + '%';
    document.querySelectorAll('.booking-progress__step').forEach(function (el) {
      el.classList.toggle('active', +el.dataset.step === n);
    });
  }

  function showStep(n) {
    document.querySelectorAll('.booking-step').forEach(function (el) {
      el.style.display = 'none';
    });
    document.getElementById('step-' + n).style.display = 'block';
    state.step = n;
    setProgress(n);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function personStr(n) {
    return n + ' ' + (n === 1 ? t('booking.person') : t('booking.persons'));
  }

  function summaryHTML(includeTotal) {
    if (!state.slot || !state.sessionType) return '';
    var rows = [
      [t('booking.summary.session'), state.sessionType.name
        + (state.slot.edition ? ' - ' + state.slot.edition : '')
        + (state.slot.artist ? ' - ' + t('booking.slot.with') + ': ' + state.slot.artist : '')],
      [t('booking.summary.date'),    fmtDate(state.slot.date)],
      [t('booking.summary.time'),    state.slot.start_time + ' – ' + state.slot.end_time],
      [t('booking.summary.group'),   personStr(state.groupSize)],
    ];
    if (state.buyout) rows.push([L('Privé sessie', 'Private session'), L('Hele sauna alleen voor jullie', 'Entire sauna just for you')]);
    if (includeTotal !== false) {
      var perPerson = (state.slot && state.slot.price_cents !== undefined && state.slot.price_cents !== null) ? state.slot.price_cents : state.sessionType.price_cents;
      var computedTotal = ((state.slot && state.slot.is_private) ? state.slot.price_cents
        : state.buyout ? buyoutCents() : perPerson * state.groupSize) + kantineCents();
      if (communityActive()) {
        computedTotal = state.slot.community_price_cents + kantineCents();
        rows.push([t('booking.community.title'), eur(state.slot.community_price_cents)]);
      }
      var finalTotal = (state.totalCents !== null && state.totalCents !== undefined) ? state.totalCents : computedTotal;
      if (kantineCents() > 0) {
        rows.push([t('booking.summary.kantine'), '+' + eur(kantineCents())]);
      }
      if (state.memberCombi) {
        // Hybride: sessie gedekt door credits, alleen het diner wordt afgerekend
        rows.push([t('booking.summary.credits'), state.memberCombi.is_unlimited ? 'Unlimited ✓' : state.memberCombi.credits_cost + ' credits ✓']);
        finalTotal = kantineCents();
      }
      if (state.creditPartial) {
        // Credits zijn persoonlijk: eigen plek op credits, extra personen (en evt. diner) worden afgerekend
        var cc = state.creditPartial.credits_cost;
        rows.push([t('booking.summary.credits.self'),
          state.creditPartial.is_unlimited ? 'Unlimited ✓' : cc + ' credit' + (cc === 1 ? '' : 's') + ' ✓']);
        finalTotal = perPerson * (state.groupSize - 1) + kantineCents();
      }
      if (state.cotenantCents > 0 && finalTotal > 0 && !state.memberCombi && !state.creditPartial) {
        rows.push([t('booking.summary.discount'), '−' + eur(state.cotenantCents)]);
      }
      rows.push([t('booking.summary.total'), finalTotal === 0 ? t('booking.free') : eur(finalTotal)]);
    }
    var html = '<div class="booking-summary-box__label">' + t('booking.summary.title') + '</div>';
    rows.forEach(function (r) {
      html += '<div class="booking-summary-row' + (r[0] === t('booking.summary.total') ? ' total' : '') + '">' +
        '<span>' + esc(r[0]) + '</span><span>' + esc(r[1]) + '</span></div>';
    });
    return html;
  }

  function proceedAfterAuth() {
    if (state.user && !state.user.waiver_signed_at) {
      document.querySelectorAll('.booking-step').forEach(function (el) { el.style.display = 'none'; });
      document.getElementById('step-4b').style.display = 'block';
      setProgress(4);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    initPayment();
  }

  // ─── Init: load session types, then open the full calendar ────────────────
  var allTypes = [];
  function initBooking() {
    // Aankomende sessies van buddy's ophalen voor de "gaat ook"-badge in de kalender
    if (state.token) {
      api('/buddies/sessions').then(function (map) {
        if (map && !map.error) {
          state.buddySlots = map;
          if (calSelectedDate) showSlotsForDate(calSelectedDate);
        }
      });
    }
    api('/session-types').then(function (types) {
      allTypes = types;
      var params = new URLSearchParams(window.location.search);

      // Kalender altijd laden zodat "terug" en volle/verleden slots niet doodlopen
      loadCalendar();

      // Quick-book: ?slot=SLOT_ID (from homepage widget)
      var preSlotId = parseInt(params.get('slot'));
      if (preSlotId) {
        api('/slots/' + preSlotId).then(function (slot) {
          if (!slot || slot.error) return;
          var matchType = types.find(function (t_) { return t_.id === slot.session_type_id || t_.id === slot.type_id; });
          if (!matchType) return;
          // Sessiedatums zijn NL-tijd; toISOString (UTC) wijst tussen 00:00 en
          // ~02:00 NL nog naar gisteren
          var todayStr = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam' }).format(new Date());
          if (slot.is_cancelled || slot.is_full || slot.date < todayStr) return;
          state.sessionType = matchType;
          state.slot = slot; // ná loadCalendar (die wist state.slot)
          var saved = parseInt(localStorage.getItem('soki_last_group_size'));
          state.groupSize = (saved && saved >= 1 && saved <= Math.min(slot.spots_left || 15, MAX_GROUP)) ? saved : 1;
          updateGroup();
          showStep(3);
        });
        return;
      }

      // Resume pending booking: ?resume=BOOKING_ID
      var resumeId = parseInt(params.get('resume'));
      if (resumeId && state.token) {
        api('/bookings/' + resumeId).then(function (b) {
          if (!b || b.error || b.status !== 'pending') return;
          state.bookingId  = b.id;
          state.groupSize  = b.party_size || b.group_size;
          state.buyout     = !!b.is_buyout;
          state.totalCents = b.total_cents;
          state.slot = {
            id:         b.time_slot_id,
            date:       b.date,
            start_time: b.start_time,
            end_time:   b.end_time,
          };
          state.sessionType = types.find(function (t_) { return t_.name === b.session_name; }) || { name: b.session_name, price_cents: b.total_cents };
          initPayment();
        });
      }
    });
  }

  // ─── Step 2: Calendar ─────────────────────────────────────────────────────

  var calYear, calMonth, calAllSlots = [], calSelectedDate = null;

  function updateCalMonthLabel() {
    if (!calYear) return;
    var MONTH_NAMES_NL = ['jan','feb','mrt','apr','mei','jun','jul','aug','sep','okt','nov','dec'];
    var MONTH_NAMES_EN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    var names = (typeof SOKI_LANG !== 'undefined' && SOKI_LANG === 'nl') ? MONTH_NAMES_NL : MONTH_NAMES_EN;
    document.getElementById('cal-month-label').textContent = names[calMonth - 1] + ' ' + calYear;
  }

  document.addEventListener('soki:lang-applied', function () {
    updateCalMonthLabel();
    if (calSelectedDate) showSlotsForDate(calSelectedDate);
  });

  function loadCalendar() {
    state.slot = null;
    resetBookingState();

    var now = new Date();
    calYear  = now.getFullYear();
    calMonth = now.getMonth() + 1; // 1-based

    fetchCalMonth(calYear, calMonth);
  }

  function fetchCalMonth(year, month) {
    var grid = document.getElementById('cal-grid');
    grid.innerHTML = '<div class="slots-loading">' + t('slots.loading') + '</div>';

    updateCalMonthLabel();

    api('/slots?year=' + year + '&month=' + month)
      .then(function (slots) {
        calAllSlots = slots;
        renderCalGrid(year, month, slots);
        // Hide slots panel when switching months
        calSelectedDate = null;
        document.getElementById('cal-slots-panel').style.display = 'none';
      })
      .catch(function () {
        grid.innerHTML = '<div class="slot-list-empty">' + t('booking.slots.error') + '</div>';
      });
  }

  function renderCalGrid(year, month, slots) {
    // Sessiedata/-tijden zijn NL-wandklok: "vandaag" en "nu" dus ook in NL-tijd
    // bepalen (toISOString is UTC en loopt 's nachts een dag achter)
    var nowNL     = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    var todayStr  = nowNL.slice(0, 10);
    var nowTime   = nowNL.slice(11, 16);

    // Build maps: date → available slot count / any (incl. full) slot count
    var available = {};
    var anySlot   = {};
    slots.forEach(function (s) {
      if (s.date < todayStr) return;
      if (s.date === todayStr && s.start_time <= nowTime) return;
      anySlot[s.date] = (anySlot[s.date] || 0) + 1;
      if (s.is_full) return;
      available[s.date] = (available[s.date] || 0) + 1;
    });

    // First weekday of month (0=Sun → convert to Mon-first: 0→6, 1→0, …)
    var firstDay = new Date(year, month - 1, 1).getDay();
    var offset   = (firstDay === 0) ? 6 : firstDay - 1;
    var daysInMonth = new Date(year, month, 0).getDate();

    var html = '';
    // Leading empty cells
    for (var i = 0; i < offset; i++) html += '<div class="cal-cell cal-cell--empty"></div>';

    for (var d = 1; d <= daysInMonth; d++) {
      var mm   = String(month).padStart(2, '0');
      var dd   = String(d).padStart(2, '0');
      var dateStr = year + '-' + mm + '-' + dd;

      var isPast    = dateStr < todayStr;
      var hasSlots  = !!anySlot[dateStr];
      var allFull   = hasSlots && !available[dateStr];
      var cls = 'cal-cell';
      if (isPast)   cls += ' cal-cell--past';
      if (hasSlots) cls += ' cal-cell--available';
      if (allFull)  cls += ' cal-cell--full';
      if (dateStr === todayStr) cls += ' cal-cell--today';

      if (!isPast && hasSlots) {
        html += '<button class="' + cls + '" data-date="' + dateStr + '">' +
          '<span class="cal-day">' + d + '</span>' +
          '<span class="cal-dot"></span>' +
          '</button>';
      } else {
        html += '<div class="' + cls + '"><span class="cal-day">' + d + '</span></div>';
      }
    }

    document.getElementById('cal-grid').innerHTML = html;

    // Bind date clicks
    document.querySelectorAll('#cal-grid .cal-cell--available').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('#cal-grid .cal-cell--selected').forEach(function (b) { b.classList.remove('cal-cell--selected'); });
        btn.classList.add('cal-cell--selected');
        showSlotsForDate(btn.dataset.date);
      });
    });
  }

  function showSlotsForDate(dateStr) {
    calSelectedDate = dateStr;
    var panel    = document.getElementById('cal-slots-panel');
    var dateEl   = document.getElementById('cal-slots-date');
    var listEl   = document.getElementById('cal-slot-list');

    dateEl.textContent = fmtDate(dateStr);
    panel.style.display = 'block';

    var nowNL    = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    var todayStr = nowNL.slice(0, 10);
    var nowTime  = nowNL.slice(11, 16);

    var daySlots = calAllSlots.filter(function (s) {
      if (s.date !== dateStr) return false;
      if (s.date === todayStr && s.start_time <= nowTime) return false;
      return true;
    });

    var available = daySlots.filter(function (s) { return !s.is_full; });
    var fullSlots = daySlots.filter(function (s) { return s.is_full; });

    if (!daySlots.length) {
      listEl.innerHTML = '<div class="slot-list-empty">' + t('booking.slots.empty') + '</div>';
      return;
    }
    if (!available.length && !fullSlots.length) {
      listEl.innerHTML = '<div class="slot-list-empty">' + t('booking.slots.empty') + '</div>';
      return;
    }

    function typeLine(s) {
      return '<div class="slot-item__type"><span class="slot-item__type-dot" style="background:' + esc(s.type_color || '#D94D1A') + '"></span>' + esc(s.session_name || '') + '</div>';
    }

    // Speciale editie (bijv. "Singles edition"): label zoals de admin het invult
    function editionLine(s) {
      return s.edition
        ? '<div class="slot-item__info" style="color:#B23A0F;font-weight:700;">✨ ' + esc(s.edition) + '</div>'
        : '';
    }

    function ambientLine(s) {
      return /ambient/i.test(s.session_name || '')
        ? '<div class="slot-item__info" data-i18n="booking.ambient.event">' + t('booking.ambient.event') + '</div>'
        : '';
    }

    // Custom type (bijv. massage): korte omschrijving uit het admin panel
    function descriptionLine(s) {
      var nl = (typeof SOKI_LANG !== 'undefined' && SOKI_LANG === 'nl');
      var txt = nl ? (s.type_description_nl || s.type_description) : (s.type_description || s.type_description_nl);
      return txt ? '<div class="slot-item__info slot-item__desc">' + esc(txt) + '</div>' : '';
    }

    function buddyLine(s) {
      var names = state.buddySlots[s.id];
      if (!names || !names.length) return '';
      var shown = names.slice(0, 2).map(esc).join(', ') + (names.length > 2 ? ' +' + (names.length - 2) : '');
      return '<div class="slot-item__info" style="color:#2E7D32;font-weight:600;">👥 ' + shown + ' ' +
        t(names.length === 1 ? 'booking.buddy.going' : 'booking.buddy.going.pl') + '</div>';
    }

    listEl.innerHTML = available.map(function (s) {
      var spotsLeft  = s.spots_left;
      var spotsHtml  = '';
      // Custom type met één plek per slot (bijv. massage): geen "laatste plek"-melding
      if (spotsLeft <= 5 && !(s.is_custom && s.capacity <= 1)) {
        var spotsClass = spotsLeft > 1 ? 'spots--orange' : 'spots--red';
        var spotsLabel = spotsLeft === 1 ? t('booking.spots.last') : spotsLeft + ' ' + t('booking.spots.left');
        spotsHtml = '<div class="slot-item__info ' + spotsClass + '">' + spotsLabel + '</div>';
      }
      var artistLine = s.artist
        ? '<div class="slot-item__info" style="color:#D94D1A;font-weight:600;">' + t('booking.slot.with') + ': ' + esc(s.artist) + '</div>'
        : '';
      var communityLine = s.community_available
        ? '<div class="slot-item__info" style="color:#2E7D32;font-weight:600;">' + t('booking.community.badge').replace('{p}', eur(s.community_price_cents)) + '</div>'
        : '';
      // Externe link: klik opent de website van de aanbieder, geen boeking bij SOKI
      if (s.external_url) {
        return '<a class="slot-item slot-item--external" href="' + esc(s.external_url) + '" target="_blank" rel="noopener">' +
          '<div>' +
            typeLine(s) +
            '<div class="slot-item__time">' + s.start_time + ' – ' + s.end_time + '</div>' +
            descriptionLine(s) +
          '</div>' +
          '<div><span class="spots-badge">' + t('booking.slot.external') + ' ↗</span></div>' +
        '</a>';
      }
      return '<div class="slot-item" data-slot-id="' + s.id + '">' +
        '<div>' +
          typeLine(s) +
          '<div class="slot-item__time">' + s.start_time + ' – ' + s.end_time + '</div>' +
          editionLine(s) +
          artistLine +
          descriptionLine(s) +
          ambientLine(s) +
          buddyLine(s) +
          spotsHtml +
          communityLine +
        '</div>' +
        '<div><span class="spots-badge">' + eur(s.price_cents) + ' p.p.</span></div>' +
      '</div>';
    }).join('') + fullSlots.map(function (s) {
      var artistLine = s.artist
        ? '<div class="slot-item__info" style="color:#D94D1A;font-weight:600;">' + t('booking.slot.with') + ': ' + esc(s.artist) + '</div>'
        : '';
      return '<div class="slot-item slot-item--full" data-slot-id="' + s.id + '" style="opacity:0.7;cursor:default;">' +
        '<div>' +
          typeLine(s) +
          '<div class="slot-item__time">' + s.start_time + ' – ' + s.end_time + '</div>' +
          editionLine(s) +
          artistLine +
          descriptionLine(s) +
          ambientLine(s) +
          buddyLine(s) +
          '<div class="slot-item__info spots--red">' + t('booking.slot.full') + '</div>' +
        '</div>' +
        '<div>' +
          '<button class="btn btn--outline btn--sm waitlist-join-btn" data-slot-id="' + s.id + '" style="font-size:12px;padding:6px 14px;">' + t('booking.slot.waitlist') + '</button>' +
        '</div>' +
      '</div>';
    }).join('');

    listEl.querySelectorAll('.slot-item:not(.slot-item--full):not(.slot-item--external)').forEach(function (el) {
      el.addEventListener('click', function () {
        listEl.querySelectorAll('.slot-item').forEach(function (c) { c.classList.remove('selected'); });
        el.classList.add('selected');
        var slotId = +el.dataset.slotId;
        state.slot = daySlots.find(function (s) { return s.id === slotId; });
        state.sessionType = allTypes.find(function (t_) { return t_.id === state.slot.session_type_id; }) || state.sessionType;
        state.communityRate = false; // keuze geldt per slot
        selectSlot();
      });
    });

    listEl.querySelectorAll('.waitlist-join-btn').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var token = localStorage.getItem('soki_token');
        if (!token) {
          alert(t('booking.waitlist.login'));
          return;
        }
        var slotId = +btn.dataset.slotId;
        var slot   = daySlots.find(function (s) { return s.id === slotId; });
        openWaitlistModal(slotId, slot, btn);
      });
    });

    // Scroll to panel
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // Calendar prev/next
  document.getElementById('cal-prev').addEventListener('click', function () {
    calMonth--;
    if (calMonth < 1) { calMonth = 12; calYear--; }
    fetchCalMonth(calYear, calMonth);
  });
  document.getElementById('cal-next').addEventListener('click', function () {
    calMonth++;
    if (calMonth > 12) { calMonth = 1; calYear++; }
    fetchCalMonth(calYear, calMonth);
  });

  // ─── Waitlist payment modal ───────────────────────────────────────────────
  function openWaitlistModal(slotId, slot, triggerBtn) {
    var existing = document.getElementById('waitlist-modal');
    if (existing) existing.remove();

    var pricePerPerson = slot ? slot.price_cents : 0;
    // Gratis sessies: geen betaling - andere teksten en direct aanmelden
    var isFreeSlot = !pricePerPerson;
    var continueLabel = t(isFreeSlot ? 'booking.waitlist.joinFree' : 'booking.waitlist.continue');
    var modal = document.createElement('div');
    modal.id = 'waitlist-modal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:1100;display:flex;align-items:center;justify-content:center;padding:24px;';
    modal.innerHTML =
      '<div style="background:#fff;border-radius:16px;padding:32px;max-width:440px;width:100%;">' +
        '<h3 style="font-family:\'Barlow Condensed\',Arial,sans-serif;font-weight:700;text-transform:uppercase;font-size:22px;color:#4A1C0C;margin:0 0 8px;">' + t('booking.waitlist.title') + '</h3>' +
        '<p style="color:#666;font-size:14px;margin:0 0 20px;">' + t(isFreeSlot ? 'booking.waitlist.infoFree' : 'booking.waitlist.info') + '</p>' +
        (slot ? '<p style="font-weight:600;color:#4A1C0C;margin:0 0 20px;">' + esc(slot.start_time) + ' – ' + esc(slot.end_time) + (isFreeSlot ? '' : ' · ' + eur(pricePerPerson) + ' p.p.') + '</p>' : '') +
        '<div style="margin-bottom:16px;">' +
          '<label style="display:block;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#8C7B6B;margin-bottom:6px;">' + t('booking.waitlist.group') + '</label>' +
          '<div style="display:flex;align-items:center;gap:12px;">' +
            '<button id="wl-minus" style="width:36px;height:36px;border-radius:50%;border:2px solid #E8D5BF;background:#fff;font-size:20px;cursor:pointer;line-height:1;">−</button>' +
            '<span id="wl-count" style="font-size:20px;font-weight:700;min-width:24px;text-align:center;">1</span>' +
            '<button id="wl-plus"  style="width:36px;height:36px;border-radius:50%;border:2px solid #E8D5BF;background:#fff;font-size:20px;cursor:pointer;line-height:1;">+</button>' +
            (isFreeSlot ? '' : '<span id="wl-total" style="margin-left:8px;font-size:16px;font-weight:600;color:#D94D1A;">' + eur(pricePerPerson) + '</span>') +
          '</div>' +
        '</div>' +
        '<div id="wl-stripe-container" style="margin-bottom:16px;"></div>' +
        '<div id="wl-error" style="color:#C62828;font-size:13px;margin-bottom:12px;display:none;"></div>' +
        '<div style="display:flex;gap:10px;">' +
          '<button id="wl-cancel-btn" class="btn btn--outline" style="flex:1;">' + t('booking.waitlist.cancel') + '</button>' +
          '<button id="wl-pay-btn" class="btn btn--primary" style="flex:2;">' + continueLabel + '</button>' +
        '</div>' +
      '</div>';

    document.body.appendChild(modal);

    var wlGroupSize = 1;
    var wlStripe = null;
    var wlElements = null;
    var wlClientSecret = null;

    function updateWlTotal() {
      var totalEl = document.getElementById('wl-total');
      if (totalEl) totalEl.textContent = eur(pricePerPerson * wlGroupSize);
      document.getElementById('wl-count').textContent = wlGroupSize;
    }

    document.getElementById('wl-minus').addEventListener('click', function () {
      if (!wlClientSecret && wlGroupSize > 1) { wlGroupSize--; updateWlTotal(); }
    });
    document.getElementById('wl-plus').addEventListener('click', function () {
      if (!wlClientSecret && wlGroupSize < 8) { wlGroupSize++; updateWlTotal(); }
    });

    document.getElementById('wl-cancel-btn').addEventListener('click', function () {
      modal.remove();
      if (triggerBtn) { triggerBtn.disabled = false; triggerBtn.textContent = t('booking.slot.waitlist'); }
    });

    document.getElementById('wl-pay-btn').addEventListener('click', function () {
      var payBtn = document.getElementById('wl-pay-btn');
      var errEl  = document.getElementById('wl-error');
      errEl.style.display = 'none';

      // Fase 1: intent pas aanmaken bij doorgaan - met de d\u00e1n gekozen groepsgrootte
      if (!wlClientSecret) {
        payBtn.disabled = true;
        payBtn.textContent = '\u2026';
        var token = localStorage.getItem('soki_token');
        fetch('/api/waitlist/' + slotId, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({ group_size: wlGroupSize }),
        }).then(function (r) { return r.json(); }).then(function (res) {
          if (res.error) {
            errEl.textContent = res.error;
            errEl.style.display = 'block';
            payBtn.disabled = false;
            payBtn.textContent = continueLabel;
            return;
          }
          if (res.free) {
            modal.remove();
            if (triggerBtn) {
              triggerBtn.textContent = t('booking.waitlist.joinedFree');
              triggerBtn.style.color = '#2E7D32';
              triggerBtn.style.borderColor = '#2E7D32';
            }
            return;
          }
          wlClientSecret = res.client_secret;
          if (!wlStripe) wlStripe = Stripe(res.publishable_key);
          wlElements = wlStripe.elements({
            clientSecret: res.client_secret,
            appearance: {
              theme: 'stripe',
              variables: { colorPrimary: '#D94D1A', colorText: '#4A1C0C', borderRadius: '10px', fontFamily: "'DM Sans','Helvetica Neue',sans-serif" },
            },
          });
          var el = wlElements.create('payment', { layout: 'tabs', defaultValues: { billingDetails: { address: { country: 'NL' } } }, wallets: { link: 'never' } });
          document.getElementById('wl-stripe-container').innerHTML = '';
          el.mount('#wl-stripe-container');
          document.getElementById('wl-minus').disabled = true;
          document.getElementById('wl-plus').disabled  = true;
          payBtn.disabled = false;
          payBtn.textContent = t('booking.waitlist.pay');
        }).catch(function () {
          errEl.textContent = t('booking.error.load');
          errEl.style.display = 'block';
          payBtn.disabled = false;
          payBtn.textContent = continueLabel;
        });
        return;
      }

      // Fase 2: betalen
      if (!wlElements) return;
      payBtn.disabled = true;
      payBtn.textContent = '\u2026';

      wlStripe.confirmPayment({
        elements: wlElements,
        confirmParams: { return_url: window.location.origin + '/payment-return' },
        redirect: 'if_required',
      }).then(function (result) {
        if (result.error) {
          errEl.textContent = result.error.message;
          errEl.style.display = 'block';
          payBtn.disabled = false;
          payBtn.textContent = t('booking.waitlist.pay');
        } else {
          modal.remove();
          if (triggerBtn) {
            triggerBtn.textContent = t('booking.waitlist.joined');
            triggerBtn.style.color = '#2E7D32';
            triggerBtn.style.borderColor = '#2E7D32';
          }
        }
      });
    });
  }

  function selectSlot() {
    resetBookingState();
    state.buyout = false;
    // Load saved group size preference (max 7 per boeking)
    var saved = parseInt(localStorage.getItem('soki_last_group_size'));
    if (saved && saved >= 1 && saved <= Math.min(state.slot ? state.slot.spots_left : 15, MAX_GROUP)) {
      state.groupSize = saved;
    } else {
      state.groupSize = 1;
    }
    updateGroup();
    showStep(3);
  }

  // ─── Step 3: Group size ───────────────────────────────────────────────────
  // Uitleg bij "hele sessie privé": eerst als aanbod (bij 7 personen), daarna
  // als bevestiging dat de sessie privé is en wat dat kost.
  function renderBuyoutBox(buyoutOk) {
    var box = document.getElementById('group-buyout-box');
    if (!box) return;
    if (!buyoutOk || (!state.buyout && state.groupSize < MAX_GROUP)) { box.style.display = 'none'; return; }
    var cap = state.slot.capacity;
    var price = eur(buyoutCents());
    var pp = eur(perPersonCents());
    box.style.display = 'block';
    if (state.buyout) {
      box.innerHTML =
        '<strong style="color:var(--brown,#4A1C0C);">🔒 ' + L('Deze sessie is privé voor jullie groep', 'This session is private for your group') + '</strong><br>' +
        '<span>' + L('Niemand anders kan deze sessie nog boeken: de sauna is van ' + state.slot.start_time + ' tot ' + state.slot.end_time + ' alleen van jullie.',
                    'Nobody else can book this session: the sauna is yours alone from ' + state.slot.start_time + ' to ' + state.slot.end_time + '.') + '</span><br>' +
        '<span>' + L('Je betaalt de volledige sessie: ' + cap + ' plekken × ' + pp + ' = <strong>' + price + '</strong>, ongeacht met hoeveel jullie komen (max. ' + cap + ').',
                    'You pay for the full session: ' + cap + ' spots × ' + pp + ' = <strong>' + price + '</strong>, regardless of how many of you come (max. ' + cap + ').') + '</span>' +
        '<br><a href="#" id="buyout-cancel" style="display:inline-block;margin-top:0.4rem;color:var(--terra,#D94D1A);font-weight:600;">' + L('Toch niet privé (max. ' + MAX_GROUP + ' personen)', 'Not private after all (max. ' + MAX_GROUP + ' people)') + '</a>';
      document.getElementById('buyout-cancel').onclick = function (e) {
        e.preventDefault();
        state.buyout = false;
        state.groupSize = MAX_GROUP;
        resetBookingState();
        updateGroup();
      };
    } else {
      box.innerHTML =
        '<strong style="color:var(--brown,#4A1C0C);">' + L('Met meer dan ' + MAX_GROUP + ' personen?', 'More than ' + MAX_GROUP + ' people?') + '</strong><br>' +
        '<span>' + L('Er heeft nog niemand geboekt voor deze sessie, dus je kunt hem helemaal privé boeken. De sauna is dan alleen voor jullie groep (tot ' + cap + ' personen). Je betaalt de volledige sessie: ' + cap + ' × ' + pp + ' = <strong>' + price + '</strong>.',
                    'Nobody has booked this session yet, so you can book it entirely private. The sauna is then just for your group (up to ' + cap + ' people). You pay for the full session: ' + cap + ' × ' + pp + ' = <strong>' + price + '</strong>.') + '</span>' +
        '<br><button type="button" class="btn btn--primary btn--sm" id="buyout-start" style="margin-top:0.6rem;">' + L('Hele sessie privé boeken', 'Book the entire session privately') + '</button>';
      document.getElementById('buyout-start').onclick = function () {
        state.buyout = true;
        state.groupSize = MAX_GROUP + 1;
        resetBookingState();
        updateGroup();
      };
    }
  }

  function updateGroup() {
    var sessEl = document.getElementById('step3-session');
    if (sessEl && state.slot && state.sessionType) {
      sessEl.innerHTML = '<span class="slot-item__type-dot" style="background:' + esc(state.sessionType.color || '#D94D1A') + ';display:inline-block;margin-right:7px;"></span>' +
        '<strong>' + esc(state.sessionType.name) + '</strong> · ' + fmtDate(state.slot.date) + ' · ' + state.slot.start_time + ' – ' + state.slot.end_time;
    }
    document.getElementById('kantine-addon-box').style.display = kantineApplies() ? 'block' : 'none';
    document.getElementById('kantine-addon-check').checked = state.kantineAddon;
    var kTitle = document.querySelector('#kantine-addon-box [data-i18n="booking.kantine.title"]');
    if (kTitle && state.user && Number(state.user.discount_pct) > 0)
      kTitle.textContent = t('booking.kantine.title').replace('€12', '€10');
    var contactBox = document.getElementById('group-contact-box');
    // Privéverhuur: vast aantal personen en één totaalprijs, afgesproken met SOKI
    if (state.slot && state.slot.is_private) {
      state.groupSize = state.slot.capacity || state.slot.spots_left || 1;
      document.getElementById('group-count').textContent = state.groupSize;
      document.getElementById('group-total').textContent = state.slot.price_cents === 0 ? t('booking.free') : eur(state.slot.price_cents);
      document.getElementById('group-caption').textContent = personStr(state.groupSize);
      document.getElementById('group-minus').disabled = true;
      document.getElementById('group-plus').disabled  = true;
      if (contactBox) contactBox.style.display = 'none';
      return;
    }
    var spotsLeft = state.slot ? state.slot.spots_left : 15;
    var buyoutOk  = canBuyout();
    if (!buyoutOk || state.groupSize <= MAX_GROUP) state.buyout = false;
    var maxGroup  = state.buyout ? state.slot.capacity : (buyoutOk ? MAX_GROUP + 1 : Math.min(spotsLeft, MAX_GROUP));
    if (state.groupSize > maxGroup) state.groupSize = maxGroup;
    // Boven de 8 zonder privé-optie (er zijn al boekingen): melding + link naar privéverhuur
    if (contactBox) contactBox.style.display = (!buyoutOk && state.groupSize >= MAX_GROUP && spotsLeft > MAX_GROUP) ? 'block' : 'none';
    renderBuyoutBox(buyoutOk);
    document.getElementById('group-count').textContent = state.groupSize;
    var perPerson = perPersonCents();
    document.getElementById('group-total').textContent = perPerson === 0 ? t('booking.free')
      : eur((state.buyout ? buyoutCents() : perPerson * state.groupSize) + kantineCents());
    document.getElementById('group-caption').textContent =
      personStr(state.groupSize) +
      (state.buyout ? ' · ' + L('hele sessie privé', 'entire session private') : '') +
      (!state.buyout && spotsLeft <= 5 ? ' · ' + spotsLeft + ' ' + t('booking.spots.left') : '') +
      (!buyoutOk && state.groupSize >= MAX_GROUP && spotsLeft > MAX_GROUP ? ' · ' + t('booking.group.max') : '');
    document.getElementById('group-minus').disabled = state.groupSize <= 1;
    document.getElementById('group-plus').disabled  = state.groupSize >= maxGroup;
  }

  // Marketing-opt-in voor al-ingelogde boekers: eenmalige checkbox in stap 4.
  // Alleen tonen zolang er nog geen toestemming is; aanvinken slaat direct op
  // en meldt de gebruiker aan op de mailinglijst.
  function refreshLoggedInOptIn() {
    var box = document.getElementById('optin-loggedin');
    if (!box) return;
    var show = state.user && !state.user.marketing_opt_in_at;
    box.style.display = show ? 'block' : 'none';
    if (show) {
      document.getElementById('marketing-opt-in-li').checked = false;
      document.getElementById('optin-li-msg').textContent = '';
    }
  }
  (function initLoggedInOptIn() {
    var cb = document.getElementById('marketing-opt-in-li');
    if (!cb) return;
    cb.addEventListener('change', function () {
      if (!cb.checked) return;
      cb.disabled = true;
      api('/auth/me/marketing-consent', { method: 'POST', body: JSON.stringify({ opt_in: true }) })
        .then(function (res) {
          cb.disabled = false;
          if (res && res.ok) {
            if (state.user) state.user.marketing_opt_in_at = res.marketing_opt_in_at || new Date().toISOString();
            document.getElementById('optin-li-msg').textContent = t('booking.optin.saved');
          } else {
            cb.checked = false;
          }
        })
        .catch(function () { cb.disabled = false; cb.checked = false; });
    });
  })();

  // ─── Step 4: Auth ─────────────────────────────────────────────────────────
  function showStep4() {
    showStep(4);
    document.getElementById('step4-summary').innerHTML = summaryHTML(false);

    if (state.token) {
      api('/auth/me').then(function (user) {
        if (user.id) {
          state.user = user;
          document.getElementById('logged-in-name').textContent = user.name;
          document.getElementById('step4-logged-in').style.display = 'block';
          document.getElementById('step4-auth').style.display = 'none';
          refreshLoggedInOptIn();
        } else {
          showAuthForms();
        }
      }).catch(showAuthForms);
    } else {
      showAuthForms();
    }
  }

  function showAuthForms() {
    state.token = null;
    localStorage.removeItem('soki_token');
    document.getElementById('step4-logged-in').style.display = 'none';
    document.getElementById('step4-auth').style.display = 'block';
  }

  // ─── Google Sign-In ────────────────────────────────────────────────────────
  var googleClientId = null;

  var gsiRendered = false;

  fetch('/api/config').then(function(r) { return r.json(); }).then(function(cfg) {
    googleClientId = cfg.googleClientId;
    initGoogleSignIn();
  });

  function initGoogleSignIn() {
    if (!googleClientId || gsiRendered) return;
    if (typeof google === 'undefined' || !google.accounts) {
      var script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.onload = function() { setupGSI(); };
      document.head.appendChild(script);
    } else {
      setupGSI();
    }
  }

  function setupGSI() {
    if (gsiRendered) return;
    gsiRendered = true;
    google.accounts.id.initialize({
      client_id: googleClientId,
      callback: function(response) {
        handleGoogleCredential(response.credential);
      },
    });
    // One Tap (prompt) wordt vaak stil geblokkeerd; render de officiële knop
    var customBtn = document.getElementById('google-signin-btn');
    var holder = document.createElement('div');
    holder.style.display = 'flex';
    holder.style.justifyContent = 'center';
    customBtn.parentNode.insertBefore(holder, customBtn);
    google.accounts.id.renderButton(holder, {
      theme: 'outline',
      size: 'large',
      shape: 'pill',
      text: 'continue_with',
      width: 320,
    });
    customBtn.style.display = 'none';
  }

  function handleGoogleCredential(credential) {
    fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: credential }),
    }).then(function(r) { return r.json(); }).then(function(res) {
      if (res.error) {
        document.getElementById('login-error').textContent = res.error;
        return;
      }
      state.token = res.token;
      localStorage.setItem('soki_token', res.token);
      state.user = res.user;
      document.getElementById('logged-in-name').textContent = res.user.name;
      document.getElementById('step4-logged-in').style.display = 'block';
      document.getElementById('step4-auth').style.display = 'none';
      refreshLoggedInOptIn();
    });
  }

  // ─── Step 5: Payment ──────────────────────────────────────────────────────
  function initPayment() {
    // Free slot (e.g. try-out weekend): skip payment entirely, confirm booking, jump to confirmation.
    var slotPrice = (state.slot && state.slot.price_cents !== undefined && state.slot.price_cents !== null)
      ? state.slot.price_cents
      : state.sessionType.price_cents;
    // Vrijwilliger (crew): eigen plek bij een reguliere saunasessie is gratis,
    // dus direct boeken zonder betaalstap. Met extra personen of het
    // Kantine-diner loopt de gewone betaling (de server rekent de eigen plek af als €0).
    var volunteerFree = !!(state.user && state.user.is_volunteer) && state.groupSize === 1 && !state.kantineAddon
      && !(state.slot && (state.slot.is_private || state.slot.is_special || state.slot.is_custom))
      && !(state.sessionType && state.sessionType.is_custom) && !communityActive();
    if (slotPrice === 0 || volunteerFree) {
      // Al geboekt (bv. terug en weer verder): geen tweede boeking aanmaken
      if (state.bookingId) { showConfirmation(); return; }
      api('/bookings', {
        method: 'POST',
        body: JSON.stringify({ slot_id: state.slot.id, group_size: state.groupSize, kantine_addon: state.kantineAddon, community_rate: communityActive(), buyout: state.buyout }),
      }).then(function (bRes) {
        if (bRes.error) {
          // Still show payment step so error is visible
          showStep(5);
          document.getElementById('stripe-errors').textContent = bRes.error;
          return;
        }
        state.bookingId  = bRes.booking_id;
        state.totalCents = bRes.total_cents;
        state.cotenantCents = bRes.cotenant_discount_cents || 0;
        showConfirmation();
      });
      return;
    }

    showStep(5);
    document.getElementById('payment-summary').innerHTML = summaryHTML();
    document.getElementById('stripe-errors').textContent = '';
    document.getElementById('promo-toggle').style.display = '';

    // Community Rate-optie: alleen tonen als het slot hem aanbiedt en er voor
    // 1 persoon wordt geboekt. Aan/uit wisselen maakt een nieuwe boeking aan
    // (ander bedrag), net als bij een promocode.
    var commBox   = document.getElementById('community-box');
    var commCheck = document.getElementById('community-check');
    var commOffer = state.slot && state.slot.community_available
      && state.slot.community_price_cents != null && state.groupSize === 1 && !state.memberCombi && !state.creditPartial;
    if (commOffer) {
      document.getElementById('community-label').textContent =
        t('booking.community.label').replace('{p}', eur(state.slot.community_price_cents)).replace('{o}', eur(state.slot.price_cents));
      commCheck.checked = !!state.communityRate;
      commBox.style.display = 'block';
      commCheck.onchange = function () {
        state.communityRate = commCheck.checked;
        resetBookingState();
        initPayment();
      };
    } else {
      commBox.style.display = 'none';
      state.communityRate = false;
    }
    if (communityActive()) {
      // Niet combineerbaar met promocodes - veld verbergen
      document.getElementById('promo-toggle').style.display = 'none';
      document.getElementById('promo-field').style.display = 'none';
      document.getElementById('promo-msg').textContent = '';
    }

    if (window.sokiTrack) sokiTrack('InitiateCheckout', {
      currency: 'EUR',
      contents: [{
        content_id:   String(state.slot ? state.slot.id : ''),
        content_type: 'product',
        content_name: state.sessionType ? state.sessionType.name : 'Sessie',
        quantity:     state.groupSize || 1,
      }],
    });

    // Check subscription first (niet bij privéverhuur: daar geldt de afgesproken
    // totaalprijs; niet bij Community Rate: dat is al het laagste tarief en
    // niet combineerbaar met credits; niet bij specials: die vallen buiten
    // membership en strippenkaart)
    var isSpecialSlot = !!(state.slot && (state.slot.is_special || state.slot.is_custom)) || !!(state.sessionType && state.sessionType.is_custom) || /^special$/i.test(state.sessionType && state.sessionType.name || '');
    if (state.token && !communityActive() && !state.buyout && !(state.slot && state.slot.is_private) && !isSpecialSlot) {
      fetch('/api/subscriptions/credit-cost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + state.token },
        body: JSON.stringify({ session_type_id: state.sessionType.id, group_size: state.groupSize }),
      }).then(function(r) { return r.json(); }).then(function(data) {
        if (data.can_book && kantineCents() > 0) {
          // Hybride: sessie met credits, alleen het diner (€10 p.p.) afrekenen.
          // Promocodes gelden hier niet - de sessie wordt al door credits gedekt.
          state.memberCombi = { credits_cost: data.credits_cost, is_unlimited: data.is_unlimited };
          document.getElementById('promo-toggle').style.display = 'none';
          document.getElementById('promo-field').style.display = 'none';
          ensureBooking(function() { initStripePayment(); });
        } else if (data.can_book) {
          // Ensure booking exists before showing member payment
          ensureBooking(function() { showMemberPayment(data); });
        } else if (data.credit_partial) {
          // Groepsboeking met credits: eigen plek met credits, extra personen (en
          // evt. diner) bijbetalen. Promocodes gelden hier niet, net als bij de
          // andere hybride creditsflow.
          state.creditPartial = { credits_cost: data.credits_cost, is_unlimited: data.is_unlimited };
          document.getElementById('promo-toggle').style.display = 'none';
          document.getElementById('promo-field').style.display = 'none';
          ensureBooking(function() { initStripePayment(); });
        } else if (data.has_subscription && !data.is_unlimited) {
          document.getElementById('stripe-errors').textContent =
            t('booking.member.insufficient').replace('{r}', data.credits_remaining).replace('{n}', data.credits_cost);
          initStripePayment();
        } else {
          initStripePayment();
        }
      }).catch(function() {
        initStripePayment();
      });
    } else {
      initStripePayment();
    }
  }

  function ensureBooking(callback) {
    if (state.bookingId) { callback(); return; }
    api('/bookings', {
      method: 'POST',
      body: JSON.stringify({ slot_id: state.slot.id, group_size: state.groupSize, kantine_addon: state.kantineAddon, community_rate: communityActive(), buyout: state.buyout }),
    }).then(function (bRes) {
      if (bRes.error) { document.getElementById('stripe-errors').textContent = bRes.error; return; }
      state.bookingId  = bRes.booking_id;
      state.totalCents = bRes.total_cents;
      state.cotenantCents = bRes.cotenant_discount_cents || 0;
      callback();
    });
  }

  function showMemberPayment(data) {
    var creditsText = data.is_unlimited
      ? t('booking.member.unlimited.note')
      : t('booking.member.credits.note').replace('{n}', data.credits_cost).replace('{r}', data.credits_remaining);

    document.getElementById('stripe-element').innerHTML =
      '<div style="background:rgba(46,125,50,0.06);border:1.5px solid rgba(46,125,50,0.3);border-radius:14px;padding:20px;text-align:center;">' +
        '<div style="font-size:1.5rem;margin-bottom:8px;">&#10003;</div>' +
        '<div style="font-weight:700;color:#2E7D32;margin-bottom:6px;">' + t('booking.member.title') + '</div>' +
        '<div style="font-size:14px;color:var(--text-muted,#8C7B6B);">' + creditsText + '</div>' +
      '</div>';

    document.getElementById('payment-request-btn-container').style.display = 'none';

    var payBtn = document.getElementById('pay-btn');
    payBtn.querySelector('#pay-label').textContent = data.is_unlimited ? t('booking.member.unlimited') : t('booking.member.credits').replace('{n}', data.credits_cost);
    payBtn.disabled = false;
    payBtn.onclick = function() {
      confirmMemberBooking(data.credits_cost, data.is_unlimited);
    };
  }

  function confirmMemberBooking(creditsCost, isUnlimited) {
    var payBtn = document.getElementById('pay-btn');
    payBtn.disabled = true;
    payBtn.querySelector('#pay-label').innerHTML = '<span class="btn-spinner"></span>';

    fetch('/api/bookings/' + state.bookingId + '/confirm-member', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + state.token },
      body: JSON.stringify({ credits_to_use: isUnlimited ? 0 : creditsCost }),
    }).then(function(r) { return r.json(); }).then(function(res) {
      if (res.error) {
        document.getElementById('stripe-errors').textContent = res.error;
        payBtn.disabled = false;
        payBtn.querySelector('#pay-label').textContent = t('booking.retry');
        return;
      }
      showConfirmation();
    });
  }

  var stripeWaitTries = 0;
  function initStripePayment() {
    var doInit = function () {
      // js.stripe.com loads deferred (or may be blocked by an ad blocker):
      // wait up to 10s for it instead of crashing on "Stripe is not defined".
      if (typeof Stripe === 'undefined') {
        if (stripeWaitTries++ < 20) { setTimeout(doInit, 500); return; }
        showPaymentError(t('booking.error.load'));
        return;
      }
      api('/payments/create-intent', {
        method: 'POST',
        body: JSON.stringify({ booking_id: state.bookingId, use_credits: !!(state.memberCombi || state.creditPartial) }),
      }).then(function (pRes) {
        if (pRes.error) { showPaymentError(pRes.error); return; }
        try {
        state.clientSecret    = pRes.client_secret;
        state.paymentIntentId = pRes.payment_intent_id;
        state.totalCents      = pRes.amount;
        document.getElementById('payment-summary').innerHTML = summaryHTML();

        if (!state.stripe) state.stripe = Stripe(pRes.publishable_key);
        state.stripeElements = state.stripe.elements({
          clientSecret: pRes.client_secret,
          appearance: {
            theme: 'stripe',
            variables: {
              colorPrimary:      '#D94D1A',
              colorText:         '#4A1C0C',
              colorBackground:   '#ffffff',
              borderRadius:      '10px',
              fontFamily:        "'DM Sans', 'Helvetica Neue', sans-serif",
            },
          },
        });
        var paymentElement = state.stripeElements.create('payment', {
          layout: 'tabs',
          defaultValues: {
            billingDetails: { address: { country: 'NL' } },
          },
          wallets: {
            link: 'never',
            applePay: 'auto',
            googlePay: 'auto',
          },
        });
        document.getElementById('stripe-element').innerHTML = '';
        paymentElement.mount('#stripe-element');
        // Surface async load failures (e.g. invalid publishable key) instead of hanging.
        paymentElement.on('loaderror', function (ev) {
          showPaymentError((ev && ev.error && ev.error.message) || t('booking.error.load'));
        });

        // ── Payment Request Button (Apple Pay / Google Pay) ──
        var paymentRequest = state.stripe.paymentRequest({
          country: 'NL',
          currency: 'eur',
          total: { label: 'Soki Social Sauna', amount: pRes.amount },
          requestPayerName: true,
          requestPayerEmail: true,
        });

        var prButton = state.stripeElements.create('paymentRequestButton', {
          paymentRequest: paymentRequest,
        });

        paymentRequest.canMakePayment().then(function (result) {
          if (result) {
            document.getElementById('payment-request-btn').innerHTML = '';
            prButton.mount('#payment-request-btn');
            document.getElementById('payment-request-btn-container').style.display = 'block';
          } else {
            document.getElementById('payment-request-btn-container').style.display = 'none';
          }
        });

        paymentRequest.on('paymentmethod', function (ev) {
          state.stripe.confirmCardPayment(
            pRes.client_secret,
            { payment_method: ev.paymentMethod.id },
            { handleActions: false }
          ).then(function (confirmResult) {
            if (confirmResult.error) {
              ev.complete('fail');
              document.getElementById('stripe-errors').textContent = confirmResult.error.message;
            } else {
              ev.complete('success');
              if (confirmResult.paymentIntent.status === 'requires_action') {
                state.stripe.confirmCardPayment(pRes.client_secret).then(function (actionResult) {
                  if (actionResult.error) {
                    document.getElementById('stripe-errors').textContent = actionResult.error.message;
                  } else {
                    api('/payments/confirm', {
                      method: 'POST',
                      body: JSON.stringify({ payment_intent_id: actionResult.paymentIntent.id }),
                    }).then(function (conf) {
                      if (conf.confirmed) showConfirmation();
                      else document.getElementById('stripe-errors').textContent = t('booking.error.payment');
                    });
                  }
                });
              } else {
                api('/payments/confirm', {
                  method: 'POST',
                  body: JSON.stringify({ payment_intent_id: confirmResult.paymentIntent.id }),
                }).then(function (conf) {
                  if (conf.confirmed) showConfirmation();
                  else document.getElementById('stripe-errors').textContent = t('booking.error.payment');
                });
              }
            }
          });
        });

        document.getElementById('pay-label').textContent = t('booking.pay.prefix') + eur(pRes.amount);

        // Reset pay button to use Stripe flow
        document.getElementById('pay-btn').disabled = false;
        document.getElementById('pay-btn').onclick = payWithStripe;
        } catch (e) {
          showPaymentError(t('booking.error.load'));
        }
      });
    };

    if (state.bookingId) {
      doInit();
      return;
    }

    api('/bookings', {
      method: 'POST',
      body: JSON.stringify({ slot_id: state.slot.id, group_size: state.groupSize, kantine_addon: state.kantineAddon, community_rate: communityActive(), buyout: state.buyout }),
    }).then(function (bRes) {
      if (bRes.error) { showPaymentError(bRes.error); return; }
      state.bookingId  = bRes.booking_id;
      state.totalCents = bRes.total_cents;
      state.cotenantCents = bRes.cotenant_discount_cents || 0;
      doInit();
    });
  }

  // Enige Stripe-afrekenhandler; altijd via pay-btn.onclick toegewezen zodat
  // gratis/member-paden hem volledig kunnen vervangen (geen dubbele dispatch).
  function payWithStripe() {
    var btn = document.getElementById('pay-btn');
    var errEl = document.getElementById('stripe-errors');
    btn.disabled = true;
    document.getElementById('pay-label').innerHTML = '<span class="btn-spinner"></span>';
    errEl.textContent = '';

    state.stripe.confirmPayment({
      elements: state.stripeElements,
      confirmParams: {
        return_url: window.location.origin + '/payment-return',
      },
      redirect: 'if_required',
    }).then(function (result) {
      if (result.error) {
        errEl.textContent = result.error.message;
        btn.disabled = false;
        document.getElementById('pay-label').textContent = t('booking.retry');
        return;
      }
      api('/payments/confirm', {
        method: 'POST',
        body: JSON.stringify({ payment_intent_id: result.paymentIntent.id }),
      }).then(function (conf) {
        if (conf.confirmed) {
          showConfirmation();
        } else {
          errEl.textContent = t('booking.error.payment');
          btn.disabled = false;
          document.getElementById('pay-label').textContent = t('booking.retry');
        }
      });
    });
  }

  function showPaymentError(message) {
    document.getElementById('stripe-errors').textContent = message;
    var payBtn = document.getElementById('pay-btn');
    payBtn.disabled = false;
    payBtn.querySelector('#pay-label').textContent = t('booking.retry');
    payBtn.onclick = function () {
      document.getElementById('stripe-errors').textContent = '';
      payBtn.disabled = true;
      payBtn.querySelector('#pay-label').innerHTML = '<span class="btn-spinner"></span>';
      payBtn.onclick = null;
      initStripePayment();
    };
  }

  // ─── Step 6: Confirmation ─────────────────────────────────────────────────
  function showConfirmation() {
    showStep(6);

    if (!state.purchaseTracked && window.sokiTrack) {
      state.purchaseTracked = true;
      sokiTrack('CompletePayment', {
        value: (state.totalCents || 0) / 100,
        currency: 'EUR',
        contents: [{
          content_id:   String(state.slot ? state.slot.id : ''),
          content_type: 'product',
          content_name: state.sessionType ? state.sessionType.name : 'Sessie',
          quantity:     state.groupSize || 1,
        }],
      });
    }

    // Save group size preference - behalve bij privéverhuur (vast, vaak groot aantal)
    if (!(state.slot && state.slot.is_private)) {
      localStorage.setItem('soki_last_group_size', String(state.groupSize));
    }

    document.getElementById('confirm-email-note').innerHTML =
      t('booking.confirm.sent') + ' <strong>' + esc(state.user ? state.user.email : '') + '</strong>' + t('booking.confirm.see');

    document.getElementById('confirm-summary').innerHTML = summaryHTML();

    // Google Calendar link
    var s = state.slot;
    var tp = state.sessionType;
    if (s && tp) {
      var d   = s.date.replace(/-/g, '');
      var st  = s.start_time.replace(':', '') + '00';
      var en  = s.end_time.replace(':', '') + '00';
      var gcalUrl = 'https://calendar.google.com/calendar/render?action=TEMPLATE' +
        '&text=' + encodeURIComponent('Soki Social Sauna – ' + tp.name) +
        '&dates=' + d + 'T' + st + '/' + d + 'T' + en +
        '&details=' + encodeURIComponent('Booking #' + state.bookingId + '\nGroup: ' + personStr(state.groupSize)) +
        '&location=' + encodeURIComponent('Europalaan 2B, Utrecht');
      document.getElementById('gcal-btn').href = gcalUrl;
    }

    // QR link on confirmation
    var qrNote = document.getElementById('confirm-qr-note');
    if (qrNote && state.bookingId) {
      qrNote.innerHTML = '<a href="/account#qr-' + state.bookingId + '" style="color:var(--terra);font-size:0.875rem;">' + t('booking.qr.note') + '</a>';
    }
  }

  // ─── Event bindings ────────────────────────────────────────────────────────
  function bind() {
    // Step 2 back

    // Step 3 nav - back goes to slot list (step 2)
    document.getElementById('back-2').addEventListener('click', function () { showStep(2); });
    document.getElementById('kantine-addon-check').addEventListener('change', function () {
      state.kantineAddon = this.checked;
      resetBookingState();
      updateGroup();
    });
    document.getElementById('next-3').addEventListener('click', showStep4);
    document.getElementById('group-minus').addEventListener('click', function () {
      if (state.groupSize > 1) { state.groupSize--; resetBookingState(); updateGroup(); }
    });
    document.getElementById('group-plus').addEventListener('click', function () {
      var max = state.buyout ? state.slot.capacity : (canBuyout() ? MAX_GROUP + 1 : Math.min(state.slot ? state.slot.spots_left : 15, MAX_GROUP));
      if (state.groupSize < max) {
        state.groupSize++;
        // Voorbij de 7 personen: dan wordt het de hele sessie privé
        if (state.groupSize > MAX_GROUP) state.buyout = true;
        resetBookingState();
        updateGroup();
      }
    });

    // Step 4 back
    ['back-3a', 'back-3b', 'back-3c'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('click', function () { showStep(3); });
    });

    document.getElementById('next-4a').addEventListener('click', proceedAfterAuth);

    document.getElementById('back-4b').addEventListener('click', showStep4);
    document.getElementById('waiver-submit').addEventListener('click', function () {
      if (!document.getElementById('waiver-agree').checked) {
        document.getElementById('waiver-error').textContent = t('waiver.error');
        return;
      }
      document.getElementById('waiver-error').textContent = '';
      var btn = document.getElementById('waiver-submit');
      btn.disabled = true;
      var token = localStorage.getItem('soki_token');
      fetch('/api/auth/me/waiver', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      }).then(function(r) {
        if (!r.ok) throw new Error('waiver failed');
        if (state.user) state.user.waiver_signed_at = new Date().toISOString();
        btn.disabled = false;
        initPayment();
      }).catch(function() {
        btn.disabled = false;
        document.getElementById('waiver-error').textContent = t('booking.error.server');
      });
    });

    // Google sign-in
    document.getElementById('google-signin-btn').addEventListener('click', initGoogleSignIn);

    // Auth tabs
    document.getElementById('tab-login').addEventListener('click', function () {
      document.getElementById('tab-login').classList.add('active');
      document.getElementById('tab-register').classList.remove('active');
      document.getElementById('login-form').style.display = 'block';
      document.getElementById('register-form').style.display = 'none';
    });
    document.getElementById('tab-register').addEventListener('click', function () {
      document.getElementById('tab-register').classList.add('active');
      document.getElementById('tab-login').classList.remove('active');
      document.getElementById('register-form').style.display = 'block';
      document.getElementById('login-form').style.display = 'none';
    });

    // Login
    document.getElementById('login-form').addEventListener('submit', function (e) {
      e.preventDefault();
      document.getElementById('login-error').textContent = '';
      var btn = e.target.querySelector('[type=submit]');
      btn.disabled = true;
      api('/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email:    document.getElementById('login-email').value,
          password: document.getElementById('login-password').value,
        }),
      }).then(function (res) {
        btn.disabled = false;
        if (res.error) { document.getElementById('login-error').textContent = res.error; return; }
        state.token = res.token;
        state.user  = res.user;
        localStorage.setItem('soki_token', res.token);
        proceedAfterAuth();
      });
    });

    // Register
    document.getElementById('register-form').addEventListener('submit', function (e) {
      e.preventDefault();
      document.getElementById('reg-error').textContent = '';
      const gdprConsent = document.getElementById('gdpr-consent');
      if (gdprConsent && !gdprConsent.checked) {
        document.getElementById('reg-error').textContent = t('booking.gdpr');
        return;
      }
      var btn = e.target.querySelector('[type=submit]');
      btn.disabled = true;
      api('/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name:     document.getElementById('reg-name').value,
          email:    document.getElementById('reg-email').value,
          password: document.getElementById('reg-password').value,
          marketing_opt_in: !!(document.getElementById('marketing-opt-in') && document.getElementById('marketing-opt-in').checked),
        }),
      }).then(function (res) {
        btn.disabled = false;
        if (res.error) { document.getElementById('reg-error').textContent = res.error; return; }
        state.token = res.token;
        state.user  = res.user;
        localStorage.setItem('soki_token', res.token);
        if (window.sokiTrack) sokiTrack('CompleteRegistration', {});
        proceedAfterAuth();
      });
    });

    // Promo code toggle
    document.getElementById('promo-toggle').addEventListener('click', function () {
      var field = document.getElementById('promo-field');
      field.style.display = field.style.display === 'none' ? 'flex' : 'none';
    });

    // Promo code apply
    document.getElementById('promo-apply').addEventListener('click', function () {
      // Promocodes zijn niet combineerbaar met Community Rate (veld is dan
      // verborgen, maar voor de zekerheid): de promoboeking zou de community-
      // boeking stil vervangen door een regulier tarief.
      if (communityActive()) return;
      var code = document.getElementById('promo-input').value.trim();
      var msgEl = document.getElementById('promo-msg');
      if (!code) { msgEl.textContent = t('promo.empty'); msgEl.style.color = '#C62828'; return; }

      var applyBtn = document.getElementById('promo-apply');
      applyBtn.disabled = true;
      msgEl.textContent = '';

      api('/bookings', {
        method: 'POST',
        body: JSON.stringify({ slot_id: state.slot.id, group_size: state.groupSize, promo_code: code, kantine_addon: state.kantineAddon, buyout: state.buyout }),
      }).then(function (res) {
        applyBtn.disabled = false;
        if (res.error) {
          msgEl.style.color = '#C62828';
          msgEl.textContent = res.error;
          return;
        }
        if (res.free) {
          state.bookingId  = res.booking_id;
          state.totalCents = 0;
          state.promoCode  = code;
          msgEl.style.color = '#2E7D32';
          msgEl.textContent = t('promo.accepted');
          document.getElementById('stripe-element').style.display = 'none';
          document.getElementById('payment-request-btn-container').style.display = 'none';
          var payBtn = document.getElementById('pay-btn');
          payBtn.disabled = false;
          payBtn.querySelector('#pay-label').textContent = t('promo.confirm');
          payBtn.onclick = function () { showConfirmation(); };
        } else if (res.discount_cents > 0) {
          state.bookingId  = res.booking_id;
          state.totalCents = res.total_cents;
          state.cotenantCents = res.cotenant_discount_cents || 0;
          state.promoCode  = code;
          msgEl.style.color = '#2E7D32';
          var saved = (res.discount_cents / 100).toFixed(2).replace('.', ',');
          var msg = t('promo.saved').replace('{amt}', saved);
          if (res.gift_card_remaining !== undefined) {
            var rem = (res.gift_card_remaining / 100).toFixed(2).replace('.', ',');
            msg += t('promo.remaining').replace('{amt}', rem);
          }
          msgEl.textContent = msg;
          // The discount created a new booking: rebuild the payment intent and
          // Stripe element so the customer is charged the discounted amount.
          document.getElementById('payment-summary').innerHTML = summaryHTML();
          var payBtnEl = document.getElementById('pay-btn');
          payBtnEl.disabled = true;
          payBtnEl.querySelector('#pay-label').innerHTML = '<span class="btn-spinner"></span>';
          initStripePayment();
        } else {
          msgEl.style.color = '#C62828';
          msgEl.textContent = t('promo.invalid');
        }
      });
    });

    // Step 5 back
    document.getElementById('back-4').addEventListener('click', showStep4);
  }

  // ─── Init ─────────────────────────────────────────────────────────────────
  bind();
  initBooking();

})();
