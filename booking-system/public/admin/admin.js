/**
 * admin/admin.js
 * Admin dashboard: login, bookings, slots, analytics.
 */

(function () {
  'use strict';

  // Ingelogd blijven: localStorage overleeft het sluiten van de app (iOS-PWA
  // wist sessionStorage). De token verloopt zelf (12 uur); een verlopen token
  // wordt bij het openen meteen opgeruimd.
  const store = {
    get(k) { try { return localStorage.getItem(k) || sessionStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { try { sessionStorage.setItem(k, v); } catch {} } },
    del(k) { try { localStorage.removeItem(k); } catch {} try { sessionStorage.removeItem(k); } catch {} },
  };
  let adminToken       = store.get('soki_admin_token');
  try {
    const exp = adminToken && JSON.parse(atob(adminToken.split('.')[1])).exp;
    if (exp && exp * 1000 < Date.now()) { adminToken = null; ['soki_admin_token', 'soki_admin_type', 'soki_staff_perms'].forEach(k => store.del(k)); }
  } catch { /* onleesbare token: de server weigert hem en logout volgt */ }
  let sessionTypes     = [];
  let isAdminUser      = store.get('soki_admin_type') !== 'staff';
  let staffPermissions = JSON.parse(store.get('soki_staff_perms') || '[]');

  // ─── Taal (NL/EN) ─────────────────────────────────────────────────────────
  // Voor internationaal personeel: menu, login, rooster, scanner en notities
  // zijn vertaald. Statische teksten via data-en / data-en-ph / data-en-title
  // in index.html, dynamische via tr(nl, en). Keuze per apparaat onthouden.
  let adminLang = store.get('soki_admin_lang') === 'en' ? 'en' : 'nl';
  const tr = (nl, en) => (adminLang === 'en' ? en : nl);
  const uiLocale = () => (adminLang === 'en' ? 'en-GB' : 'nl-NL');
  function applyLang() {
    document.documentElement.lang = adminLang;
    const en = adminLang === 'en';
    document.querySelectorAll('[data-en]').forEach(el => {
      if (el.dataset.nl === undefined) el.dataset.nl = el.textContent;
      el.textContent = en ? el.dataset.en : el.dataset.nl;
    });
    document.querySelectorAll('[data-en-ph]').forEach(el => {
      if (el.dataset.nlPh === undefined) el.dataset.nlPh = el.placeholder;
      el.placeholder = en ? el.dataset.enPh : el.dataset.nlPh;
    });
    document.querySelectorAll('[data-en-title]').forEach(el => {
      if (el.dataset.nlTitle === undefined) el.dataset.nlTitle = el.title;
      el.title = en ? el.dataset.enTitle : el.dataset.nlTitle;
    });
    document.querySelectorAll('.lang-toggle').forEach(b => {
      b.textContent = b.closest('#login-screen') ? (en ? 'Nederlands' : 'English') : (en ? 'NL' : 'EN');
    });
  }
  applyLang();
  document.querySelectorAll('.lang-toggle').forEach(b => b.addEventListener('click', () => {
    adminLang = adminLang === 'en' ? 'nl' : 'en';
    store.set('soki_admin_lang', adminLang);
    applyLang();
    // Huidige pagina opnieuw opbouwen in de nieuwe taal
    const active = document.querySelector('.nav-item.active[data-view]');
    // Walk-in niet opnieuw opbouwen: dat zou ingevulde gegevens wissen
    if (adminToken && active && active.dataset.view !== 'walkin') showView(active.dataset.view);
  }));

  function hasPermission(perm) {
    return isAdminUser || staffPermissions.includes(perm);
  }

  function parseJwt(token) {
    try { return JSON.parse(atob(token.split('.')[1])); } catch { return {}; }
  }

  // ─── API ──────────────────────────────────────────────────────────────────
  function api(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (adminToken) headers['Authorization'] = 'Bearer ' + adminToken;
    return fetch('/api/admin' + path, { headers, ...opts }).then(r => {
      if (r.status === 401) {
        logout();
        throw new Error('Unauthorized');
      }
      return r.json();
    });
  }

  // Zoals api(), maar gooit bij een foutantwoord ({error}): voor acties waar
  // de UI anders "gelukt" meldt terwijl de server iets weigerde (403/400/500)
  async function apiOk(path, opts) {
    const res = await api(path, opts);
    if (res && res.error) throw new Error(res.error);
    return res;
  }

  function formatEur(cents) {
    return '€' + (cents / 100).toFixed(2).replace('.', ',');
  }

  // Creditsboekingen tonen credits + bron i.p.v. het geldbedrag
  function formatBookingPayment(b) {
    const credits = parseFloat(b.credits_used) || 0;
    if (credits <= 0) return formatEur(b.total_cents);
    const n = String(credits).replace('.', ',');
    const bron = b.punch_pass_id
      ? (Number(b.punch_pass_price_cents) === 0 ? 'gratis credits' : 'strippenkaart')
      : 'abonnement';
    const paid = Number(b.paid_cents) || 0;
    return `${n} credit${credits === 1 ? '' : 's'} <span style="font-size:11px;color:var(--muted)">(${bron})</span>${paid > 0 ? ' + ' + formatEur(paid) : ''}`;
  }

  // Escape ALL user-controlled values before interpolating into innerHTML (XSS)
  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // 'YYYY-MM-DD' in Nederlandse tijd (toISOString is UTC: rond middernacht een dag/maand ernaast)
  function nlDate(d) {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam' }).format(d);
  }

  function formatDate(dateStr) {
    if (!dateStr) return '–';
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  // cancel_reason 'unpaid': nooit afgerond (betaling niet voltooid), geen
  // echte annulering - grijs label zodat het niet als annulering oogt
  function statusBadge(status, reason) {
    const map = {
      confirmed: ['Bevestigd', 'confirmed'],
      pending:   ['In behandeling', 'pending'],
      cancelled: ['Geannuleerd', 'cancelled'],
      unpaid:    ['Niet afgerond', 'unpaid'],
    };
    const key = status === 'cancelled' && reason === 'unpaid' ? 'unpaid' : status;
    const [label, cls] = map[key] || ['–', 'pending'];
    return `<span class="status-badge status-badge--${cls}">${label}</span>`;
  }

  // ─── Login ────────────────────────────────────────────────────────────────
  document.getElementById('admin-login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const err = document.getElementById('login-err');
    err.textContent = '';
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;

    let res;
    try {
      res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email:    document.getElementById('admin-email').value.trim(),
          password: document.getElementById('admin-password').value,
        }),
      }).then(r => r.json());
    } catch {
      res = { error: tr('Inloggen lukt nu niet. Controleer je verbinding en probeer het opnieuw.', 'Cannot log in right now. Check your connection and try again.') };
    } finally {
      btn.disabled = false;
    }
    if (res.error) { err.textContent = res.error === 'Invalid credentials' ? tr('Onjuist e-mailadres of wachtwoord.', 'Incorrect email address or password.') : (adminLang === 'en' && /^Te veel inlogpogingen/.test(res.error) ? 'Too many login attempts. Try again in 15 minutes.' : res.error); return; }
    adminToken       = res.token;
    isAdminUser      = res.type !== 'staff';
    staffPermissions = res.permissions || [];
    store.set('soki_admin_token', res.token);
    store.set('soki_admin_type',  res.type || 'admin');
    store.set('soki_staff_perms', JSON.stringify(staffPermissions));
    showApp();
  });

  function logout() {
    adminToken = null;
    store.del('soki_admin_token');
    store.del('soki_admin_type');
    store.del('soki_staff_perms');
    document.getElementById('app').style.display = 'none';
    document.getElementById('login-screen').style.display = 'flex';
  }

  document.getElementById('admin-logout').addEventListener('click', logout);

  // Combi-deal Kantine: permanente deelbare link voor de koks kopiëren
  document.getElementById('kantine-link-copy').addEventListener('click', async function () {
    const btn = this;
    let url;
    try {
      const r = await api('/kantine-link');
      if (r.error || !r.url) throw new Error(r.error || 'geen link ontvangen');
      url = r.url;
    } catch (e) {
      alert('Link ophalen mislukt: ' + (e.message || 'onbekende fout'));
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      btn.textContent = 'Gekopieerd ✓';
      setTimeout(() => { btn.textContent = 'Deelbare link kopiëren'; }, 2500);
    } catch {
      prompt('Kopieer de link handmatig:', url);
    }
  });

  // Permission → nav view mapping
  const PERM_NAV = { dashboard: 'revenue', revenue: 'revenue', bookings: 'bookings', slots: 'slots', schedule: 'schedule', scan: 'scan', customers: 'customers', generate: 'generate', messages: 'messages', walkin: 'walkin', subscriptions: 'subscriptions', giftcards: 'giftcards', discounts: 'discounts', highlights: '__admin', roster: '__admin' };

  function applyPermissions() {
    document.querySelectorAll('.nav-item[data-view]').forEach(btn => {
      const view = btn.dataset.view;
      // Medewerkers: alleen het eigen-wachtwoordblok onder "Medewerkers"
      if (view === 'staff') { btn.style.display = ''; return; }
      const perm = PERM_NAV[view];
      btn.style.display = (!perm || hasPermission(perm)) ? '' : 'none';
    });
    // Onderdelen binnen een pagina die alleen de beheerder mag (bijv. alle
    // abonnementen pauzeren, strippenkaartprijzen)
    document.querySelectorAll('.admin-only').forEach(el => { el.style.display = isAdminUser ? '' : 'none'; });
    const addSlotBtn = document.getElementById('add-slot-btn');
    if (addSlotBtn) addSlotBtn.style.display = isAdminUser ? '' : 'none';
    const kantineCard = document.getElementById('kantine-link-copy');
    if (kantineCard) kantineCard.closest('.table-card').style.display = isAdminUser ? '' : 'none';
    const ownPw = document.getElementById('change-own-pw-section');
    if (ownPw) ownPw.style.display = isAdminUser ? 'none' : '';
    // Show user name in topbar for staff
    const payload = parseJwt(adminToken);
    const nameEl = document.getElementById('topbar-user-name');
    if (nameEl) nameEl.textContent = isAdminUser ? 'Admin' : (payload.name || 'Staff');
  }

  function firstAllowedView() {
    if (isAdminUser)               return 'dashboard';
    if (hasPermission('schedule')) return 'schedule';
    if (hasPermission('bookings')) return 'bookings';
    if (hasPermission('customers'))return 'customers';
    if (hasPermission('messages')) return 'messages';
    if (hasPermission('slots'))    return 'slots';
    if (hasPermission('revenue'))  return 'dashboard';
    const other = ['scan', 'walkin', 'subscriptions', 'giftcards', 'discounts', 'generate'].find(v => hasPermission(v));
    // Geen enkele pagina: alleen het blok om het eigen wachtwoord te wijzigen
    return other || 'staff';
  }

  function showApp() {
    document.getElementById('login-screen').style.display = 'none';
    document.getElementById('app').style.display = 'block';
    loadSessionTypes();
    applyPermissions();
    showView(firstAllowedView());
  }

  // ─── Mobiel menu ──────────────────────────────────────────────────────────
  const sidebarEl = document.querySelector('.sidebar');
  const backdropEl = document.getElementById('sidebar-backdrop');
  function closeSidebar() {
    sidebarEl.classList.remove('open');
    backdropEl.classList.remove('open');
  }
  document.getElementById('menu-toggle').addEventListener('click', () => {
    const open = sidebarEl.classList.toggle('open');
    backdropEl.classList.toggle('open', open);
  });
  backdropEl.addEventListener('click', closeSidebar);

  // ─── Views ────────────────────────────────────────────────────────────────
  document.querySelectorAll('.nav-item[data-view]').forEach(btn => {
    btn.addEventListener('click', () => { showView(btn.dataset.view); closeSidebar(); });
  });

  // Vernieuwknop: als PWA op mobiel is er geen browser-refresh beschikbaar
  document.getElementById('refresh-view').addEventListener('click', () => {
    const active = document.querySelector('.nav-item.active[data-view]');
    showView(active ? active.dataset.view : firstAllowedView());
  });

  function showView(name) {
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    document.getElementById('view-' + name).classList.add('active');
    const navBtn = document.querySelector('.nav-item[data-view="' + name + '"]');
    if (navBtn) navBtn.classList.add('active');

    const titlesEn = { dashboard: 'Dashboard', revenue: 'Revenue & analytics', bookings: 'Bookings', slots: 'Time slots', schedule: 'Schedule', scan: 'Scan tickets', customers: 'Customers', generate: 'Generate slots', messages: 'Messages', walkin: 'Walk-in booking', subscriptions: 'Memberships', giftcards: 'Gift cards', discounts: 'Discount codes', highlights: 'Highlights', roster: 'Staff roster', staff: 'Staff' };
    const titlesNl = { dashboard: 'Dashboard', revenue: 'Omzet & Analytics', bookings: 'Boekingen', slots: 'Tijdslots', schedule: 'Rooster', scan: 'Scan tickets', customers: 'Klanten', generate: 'Slots genereren', messages: 'Berichten', walkin: 'Walk-in boeken', subscriptions: 'Abonnementen', giftcards: 'Cadeaubonnen', discounts: 'Kortingscodes', highlights: 'Uitgelicht', roster: 'Personeelsrooster', staff: 'Medewerkers' };
    const titles = adminLang === 'en' ? titlesEn : titlesNl;
    document.getElementById('topbar-title').textContent = titles[name] || name;

    if (name === 'dashboard') loadDashboard();
    if (name === 'revenue')   loadDashboard();
    if (name === 'bookings')  loadBookings();
    if (name === 'slots')     loadSlots();
    if (name === 'schedule')  loadSchedule();
    if (name === 'scan')      resetTicketScan();
    if (name === 'customers') loadCustomers();
    if (name === 'generate')  loadGenerate();
    if (name === 'messages')  loadMessages();
    // Een lopende QR-betaling niet wissen bij even wisselen van scherm
    if (name === 'walkin' && !walkinPollTimer) resetWalkin();
    if (name === 'subscriptions') { loadSubscriptions(); loadPunchBundles(); loadPunchPasses(); }
    if (name === 'giftcards')     loadGiftCards();
    if (name === 'discounts')     loadDiscounts();
    if (name === 'highlights')    loadHighlights();
    if (name === 'roster')        loadRoster();
    if (name === 'staff') {
      // Admin sees full staff management; staff only sees own password change
      const createSection = document.querySelector('#view-staff .table-card');
      const staffListSection = document.getElementById('staff-list');
      const staffListHeader  = document.querySelector('#view-staff .section-header');
      if (createSection) createSection.style.display = isAdminUser ? '' : 'none';
      if (staffListSection) staffListSection.style.display = isAdminUser ? '' : 'none';
      if (staffListHeader)  staffListHeader.style.display  = isAdminUser ? '' : 'none';
      if (isAdminUser) loadStaff();
    }
  }

  // ─── Dashboard ────────────────────────────────────────────────────────────
  async function loadRecentBookings() {
    const card = document.getElementById('recent-bookings-card');
    const el   = document.getElementById('recent-bookings');
    if (!hasPermission('bookings')) { card.style.display = 'none'; return; }
    try {
      const bookings = await api('/bookings?recent=10');
      if (bookings.error) { el.innerHTML = '–'; return; }
      if (!bookings.length) { el.innerHTML = '<p style="color:var(--muted);padding:12px 0;">Nog geen boekingen.</p>'; return; }
      el.innerHTML = bookings.map(b => `
        <div style="display:flex;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid rgba(0,0,0,.05);">
          <div style="flex:1;min-width:0;">
            <div style="font-weight:600;font-size:14px;">${escapeHtml(b.customer_name)}
              <span style="font-weight:400;color:var(--muted)">· ${escapeHtml(b.session_name)}${b.group_size > 1 ? ` · ${b.group_size} pers.` : ''}</span>
            </div>
            <div style="font-size:12px;color:var(--muted)">Sessie: ${formatDate(typeof b.date === 'string' ? b.date.slice(0, 10) : b.date)} ${b.start_time ? b.start_time.slice(0, 5) : ''} · Geboekt: ${fmtDateTime(b.created_at)}</div>
          </div>
          <div style="text-align:right;flex-shrink:0;">
            <div class="rev-amount" style="font-size:13px;font-weight:600;">${formatBookingPayment(b)}</div>
            ${b.discount_code ? `<div style="font-size:11px;color:var(--muted)">🏷️ ${escapeHtml(b.discount_code)}</div>` : ''}
            ${statusBadge(b.status, b.cancel_reason)}
          </div>
        </div>
      `).join('');
    } catch { el.innerHTML = '–'; }
  }

  async function loadDashboard() {
    const canSeeRevenue = isAdminUser || hasPermission('revenue');

    // Staff without revenue: show only forward view
    if (!canSeeRevenue) {
      document.getElementById('revenue-toggle-row').style.display = 'none';
      document.getElementById('revenue-charts').style.display = 'none';
      document.getElementById('stat-grid').style.display = 'none';
      document.getElementById('staff-forward-view').style.display = 'block';
      const fwd = await api('/analytics/enhanced');
      const el  = document.getElementById('staff-forward-list');
      if (fwd.error || !fwd.forwardView) { el.innerHTML = '–'; return; }
      el.innerHTML = fwd.forwardView.length === 0 ? '<p style="color:var(--text-muted)">Geen sessies gepland.</p>' :
        fwd.forwardView.map(s => {
          const pct = s.capacity ? Math.round(s.booked / s.capacity * 100) : 0;
          return `<div style="display:flex;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid rgba(0,0,0,.05);">
            <div style="width:8px;height:8px;border-radius:50%;background:${s.color||'#D94D1A'};flex-shrink:0;"></div>
            <div style="flex:1;min-width:0;">
              <div style="font-weight:600;font-size:14px;">${escapeHtml(s.session_name)} <span style="font-weight:400;color:var(--text-muted)">${s.start_time}–${s.end_time}</span></div>
              <div style="font-size:12px;color:var(--text-muted)">${s.date}</div>
            </div>
            <div style="text-align:right;font-size:13px;font-weight:600;">${s.booked}/${s.capacity} <span style="font-weight:400;color:${pct>=90?'#C62828':'var(--text-muted)'}">(${pct}%)</span></div>
          </div>`;
        }).join('');
      return;
    }

    loadRecentBookings();

    let data, enhanced;
    try {
      [data, enhanced] = await Promise.all([
        api('/analytics'),
        api('/analytics/enhanced'),
      ]);
    } catch (err) {
      document.getElementById('stat-grid').innerHTML = `<div style="color:#C62828;padding:12px">Fout bij laden: ${err.message}</div>`;
      ['occupancy-bars','subscription-stats','peak-heatmap','retention-bars','forward-view'].forEach(id => {
        document.getElementById(id).innerHTML = '–';
      });
      return;
    }
    if (enhanced.error) {
      document.getElementById('stat-grid').innerHTML = `<div style="color:#C62828;padding:12px">Analytics fout: ${enhanced.error}</div>`;
      return;
    }

    // ── Stat cards (row 1) ──
    const totalMembers = enhanced.subscriptionPlans.reduce((s, p) => s + p.active_count, 0);
    const nowMonth   = nlDate(new Date()).slice(0, 7);
    const monthEntry = (enhanced.revenuePerMonth || []).find(m => m.month === nowMonth);
    const monthRev   = monthEntry ? monthEntry.revenue_cents : 0;
    const proj       = enhanced.currentMonthProjection;
    const vis = data.visitors || {};
    document.getElementById('stat-grid').innerHTML = [
      { label: 'Bezoekers totaal', value: vis.persons ?? 0, sub: [
          `${vis.bookings ?? 0} boekingen · ${vis.customers ?? 0} unieke klanten`,
          `${vis.persons_month ?? 0} deze maand`,
        ].join('<br>') },
      { label: 'Totaal boekingen',  value: data.totalBookings,         sub: 'actief' },
      { label: 'Bevestigd',         value: data.confirmedBookings,      sub: 'betaald' },
      { label: 'Omzet deze maand', value: formatEur(monthRev), mask: true, sub: [
          proj && proj.projected_cents > 0 ? `prognose ${formatEur(proj.projected_cents)}${proj.committed_cents > 0 ? ` (waarvan ${formatEur(proj.committed_cents)} al geboekt)` : ''}` : '',
          `totaal ${formatEur(data.totalRevenue)}`,
          `waarvan ${formatEur(data.membershipRevenue || 0)} memberships,`,
          `${formatEur(data.giftCardRevenue)} cadeaubonnen`,
          `en ${formatEur(data.punchPassRevenue)} strippenkaarten`,
        ].filter(Boolean).join('<br>') },
      { label: 'Abonnementen',      value: formatEur(enhanced.mrr), mask: true, sub: totalMembers + ' actieve leden · per maand, op wat leden echt betalen' },
      { label: 'Mailinglijst',      value: data.marketingOptIns ?? 0,  sub: 'opt-ins via het boekingsproces' },
    ].map(s => `
      <div class="stat-card">
        <div class="stat-card__label">${s.label}</div>
        <div class="stat-card__value${s.mask ? ' rev-amount' : ''}">${s.value}</div>
        <div class="stat-card__sub${s.mask ? ' rev-amount' : ''}">${s.sub}</div>
      </div>
    `).join('');

    renderRevenueChart(enhanced.revenuePerWeek);
    renderOccupancy(enhanced.occupancy);
    renderPeakHeatmap(enhanced.peakDays);
    renderRetention(enhanced.customerRetention, enhanced.cancellationRate, data.buddies);
    renderForwardView(enhanced.forwardView);
    renderSubscriptions(enhanced.subscriptionPlans, enhanced.mrr);
    renderMonthlyRevenueChart(enhanced.revenuePerMonth, enhanced.currentMonthProjection);
    loadInsights(enhanced.forwardView);
  }

  document.getElementById('revenue-toggle').addEventListener('click', () => {
    const hidden = document.getElementById('view-dashboard').classList.toggle('rev-blur');
    document.getElementById('revenue-toggle').textContent = hidden ? '👁 Omzet tonen' : '🙈 Omzet verbergen';
  });

  function renderRevenueChart(weeks) {
    const maxRev = Math.max(...weeks.map(w => w.revenue_cents), 1);
    // ISO-weken: 9 jan 2027 valt in 2027-W01 (2026 heeft een week 53). Het
    // jaartal tonen bij de eerste week en waar het jaar wisselt. Toekomstige
    // weken zijn lichter: dat is al geboekte omzet, nog niet gerealiseerd.
    document.getElementById('chart-columns').innerHTML = weeks.map((w, i) => {
      const yearChange = i === 0 || weeks[i - 1].week.slice(0, 4) !== w.week.slice(0, 4);
      const label = w.week.slice(5) + (yearChange ? ` '${w.week.slice(2, 4)}` : '');
      return `
      <div class="chart-col" title="${w.week}: ${formatEur(w.revenue_cents)} · ${w.bookings} boekingen${w.future ? ' (al geboekt)' : ''}">
        <div class="chart-bar-value">${w.revenue_cents > 0 ? formatEur(w.revenue_cents) : ''}</div>
        <div class="chart-bar${w.future ? ' chart-bar--future' : ''}" style="height:${Math.max(3, w.revenue_cents / maxRev * 120)}px"></div>
        <div class="chart-label">${label}${w.future ? '<br><span style="font-size:9px;">geboekt</span>' : ''}</div>
      </div>`;
    }).join('');
    // Naar de huidige week scrollen (rechts daarvan staan de geboekte weken)
    const wrapW = document.getElementById('chart-columns').closest('.chart-wrap');
    const firstFuture = weeks.findIndex(w => w.future);
    if (wrapW) requestAnimationFrame(() => {
      const cols = document.querySelectorAll('#chart-columns .chart-col');
      const target = firstFuture > 0 ? cols[firstFuture - 1] : cols[cols.length - 1];
      if (target) wrapW.scrollLeft = Math.max(0, target.offsetLeft - wrapW.clientWidth / 2);
    });
    // Update chart title
    const titleEl = document.querySelector('#chart-revenue .table-card__title');
    if (titleEl) titleEl.textContent = 'Omzet per week (\u20AC)';
  }

  function renderMonthlyRevenueChart(months, projection) {
    const allValues = months.map(m => m.revenue_cents);
    if (projection && projection.projected_cents > 0) allValues.push(projection.projected_cents);
    const maxRev = Math.max(...allValues, 1);

    const currentMonth = nlDate(new Date()).slice(0, 7); // YYYY-MM

    const cols = months.map(m => {
      const isCurrent = m.month === currentMonth;
      const height = Math.max(3, m.revenue_cents / maxRev * 120);
      const label = m.month.slice(5); // MM
      const monthNames = ['','Jan','Feb','Mrt','Apr','Mei','Jun','Jul','Aug','Sep','Okt','Nov','Dec'];
      const monthLabel = monthNames[parseInt(label)] || label;

      // Projection overlay for current month
      const projHeight = isCurrent && projection ? Math.max(3, projection.projected_cents / maxRev * 120) : 0;
      const projBar = isCurrent && projHeight > height ? `<div class="chart-bar chart-bar--projected" style="height:${projHeight}px;position:absolute;bottom:0;left:0;right:0;opacity:0.25;background:var(--terra);border-radius:4px 4px 0 0;"></div>` : '';

      return `<div class="chart-col" style="position:relative" title="${m.month}: ${formatEur(m.revenue_cents)}${isCurrent && projection ? ' \u00B7 Prognose: ' + formatEur(projection.projected_cents) : ''}">
        <div class="chart-bar-value">${m.revenue_cents > 0 ? formatEur(m.revenue_cents) : ''}</div>
        <div style="position:relative;display:inline-block;width:100%">
          ${projBar}
          <div class="chart-bar${isCurrent ? ' chart-bar--current' : ''}" style="height:${height}px"></div>
        </div>
        <div class="chart-label">${monthLabel}${isCurrent ? ' \u25B8' : ''}</div>
      </div>`;
    });

    document.getElementById('monthly-chart-columns').innerHTML = cols.join('');
    scrollChartToLatest('monthly-chart-columns');
  }

  // Op mobiel scrollt de grafiek horizontaal: begin bij de meest recente periode
  function scrollChartToLatest(columnsId) {
    const wrap = document.getElementById(columnsId)?.closest('.chart-wrap');
    if (wrap) requestAnimationFrame(() => { wrap.scrollLeft = wrap.scrollWidth; });
  }

  function renderOccupancy(data) {
    const el = document.getElementById('occupancy-bars');
    if (!el) return;
    el.innerHTML = data.map(d => {
      const pct = d.total_capacity > 0 ? Math.round(d.booked / d.total_capacity * 100) : 0;
      return `
        <div style="margin-bottom:14px;">
          <div style="display:flex;justify-content:space-between;margin-bottom:5px;">
            <span style="font-size:13px;font-weight:600;color:var(--brown)">${escapeHtml(d.name)}</span>
            <span style="font-size:13px;font-weight:700;color:${pct >= 75 ? '#2E7D32' : pct >= 40 ? '#F57F17' : 'var(--muted)'}">${pct}%</span>
          </div>
          <div style="height:8px;background:var(--border);border-radius:4px;overflow:hidden;">
            <div style="height:100%;width:${pct}%;background:${d.color || 'var(--terra)'};border-radius:4px;transition:width .4s;"></div>
          </div>
          <div style="font-size:11px;color:var(--muted);margin-top:3px;">${d.booked} / ${d.total_capacity} plekken · ${d.total_slots} sessies (30 dgn)</div>
        </div>
      `;
    }).join('');
  }

  function renderPeakHeatmap(data) {
    const el = document.getElementById('peak-heatmap');
    if (!el) return;

    const days = ['Zo','Ma','Di','Wo','Do','Vr','Za'];
    const hours = [10,11,12,13,14,15,16,17,18,19,20,21];

    // Build lookup
    const map = {};
    data.forEach(d => { map[`${d.dow}-${d.hour}`] = d.bookings; });
    const maxVal = Math.max(...data.map(d => d.bookings), 1);

    let html = '<div style="overflow-x:auto;"><table style="border-collapse:collapse;font-size:11px;width:100%;">';
    // Header row
    html += '<tr><th style="padding:4px 6px;color:var(--muted);font-weight:600;text-align:left;"></th>';
    hours.forEach(h => {
      html += `<th style="padding:4px 3px;color:var(--muted);font-weight:600;text-align:center;">${h}u</th>`;
    });
    html += '</tr>';

    // Day rows (1=Mon … 6=Sat, 0=Sun → reorder to Mon–Sun)
    [1,2,3,4,5,6,0].forEach(dow => {
      html += `<tr><td style="padding:4px 6px;font-weight:600;color:var(--brown);white-space:nowrap;">${days[dow]}</td>`;
      hours.forEach(h => {
        const val = map[`${dow}-${h}`] || 0;
        const intensity = val / maxVal;
        const bg = val === 0 ? 'var(--white)' : `rgba(217,77,26,${0.12 + intensity * 0.78})`;
        const color = intensity > 0.5 ? '#fff' : 'var(--brown)';
        html += `<td style="padding:5px 3px;text-align:center;background:${bg};color:${color};border-radius:4px;font-weight:${val>0?'700':'400'};">${val > 0 ? val : ''}</td>`;
      });
      html += '</tr>';
    });
    html += '</table></div>';
    el.innerHTML = html;
  }

  function renderRetention(retention, cancellation, buddies) {
    const el = document.getElementById('retention-bars');
    if (!el) return;

    // Build cancellation map
    const cancelMap = {};
    cancellation.forEach(c => { cancelMap[c.month] = c; });

    el.innerHTML = retention.map(r => {
      const total = r.new_customers + r.returning_customers;
      const newPct = total > 0 ? Math.round(r.new_customers / total * 100) : 0;
      const c = cancelMap[r.month];
      const cancelPct = c && c.total > 0 ? Math.round(c.cancelled / c.total * 100) : 0;
      const monthLabel = new Date(r.month + '-15').toLocaleDateString('nl-NL', { month: 'short', year: '2-digit' });
      return `
        <div style="margin-bottom:16px;">
          <div style="display:flex;justify-content:space-between;margin-bottom:5px;align-items:center;">
            <span style="font-size:12px;font-weight:700;color:var(--brown);">${monthLabel}</span>
            <span style="font-size:11px;color:var(--muted);">${total} klanten · ${cancelPct}% van de boekingen geannuleerd</span>
          </div>
          <div style="height:10px;border-radius:5px;overflow:hidden;display:flex;">
            <div style="width:${newPct}%;background:var(--terra);transition:width .4s;" title="Nieuw: ${r.new_customers}"></div>
            <div style="width:${100-newPct}%;background:rgba(217,77,26,0.22);transition:width .4s;" title="Terugkerend: ${r.returning_customers}"></div>
          </div>
          <div style="display:flex;gap:12px;margin-top:4px;">
            <span style="font-size:10px;color:var(--terra);">■ Nieuw: ${r.new_customers}</span>
            <span style="font-size:10px;color:rgba(217,77,26,0.6);">■ Terugkerend: ${r.returning_customers}</span>
          </div>
        </div>
      `;
    }).join('') || '<p style="color:var(--muted);font-size:13px;">Nog geen data.</p>';

    const b = buddies || {};
    const pct = b.total_users > 0 ? Math.round((b.with_buddy || 0) / b.total_users * 100) : 0;
    el.innerHTML += `
      <div style="border-top:1px solid var(--border);margin-top:8px;padding-top:14px;">
        <div style="display:flex;justify-content:space-between;align-items:baseline;">
          <span style="font-size:12px;font-weight:700;color:var(--brown);">Klanten met buddy's</span>
          <span style="font-size:18px;font-weight:700;color:var(--brown);">${b.with_buddy ?? 0}</span>
        </div>
        <div style="font-size:11px;color:var(--muted);margin-top:4px;">
          ${pct}% van alle klanten · ${b.with_multiple ?? 0} met 2 of meer buddy's · ${b.pairs ?? 0} koppels · ${b.pending ?? 0} open verzoeken
        </div>
      </div>`;
  }

  function renderForwardView(slots) {
    const el = document.getElementById('forward-view');
    if (!el) return;
    if (!slots.length) { el.innerHTML = '<p style="color:var(--muted);font-size:13px;padding:12px;">Geen aankomende sessies.</p>'; return; }

    // Group by date
    const grouped = {};
    slots.forEach(s => { if (!grouped[s.date]) grouped[s.date] = []; grouped[s.date].push(s); });

    el.innerHTML = Object.keys(grouped).map(date => {
      const label = new Date(date + 'T12:00:00').toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' });
      const rows = grouped[date].map(s => {
        const pct = s.capacity > 0 ? Math.round(s.booked / s.capacity * 100) : 0;
        const fillColor = pct >= 85 ? '#2E7D32' : pct >= 50 ? '#F57F17' : 'var(--terra)';
        return `
          <div style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px solid var(--border);">
            <div style="width:8px;height:8px;border-radius:50%;background:${s.color};flex-shrink:0;"></div>
            <div style="flex:1;min-width:0;">
              <div style="font-size:13px;font-weight:600;color:var(--brown);">${escapeHtml(s.session_name)}</div>
              <div style="font-size:11px;color:var(--muted);">${s.start_time}–${s.end_time}</div>
            </div>
            <div style="text-align:right;">
              <div style="font-size:12px;font-weight:700;color:${fillColor};">${pct}%</div>
              <div style="font-size:10px;color:var(--muted);">${s.booked}/${s.capacity}</div>
            </div>
            <div style="width:60px;height:6px;background:var(--border);border-radius:3px;overflow:hidden;">
              <div style="height:100%;width:${pct}%;background:${fillColor};border-radius:3px;"></div>
            </div>
          </div>`;
      }).join('');
      return `<div style="margin-bottom:14px;"><div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin-bottom:4px;">${label}</div>${rows}</div>`;
    }).join('');
  }

  function renderSubscriptions(plans, mrr) {
    const el = document.getElementById('subscription-stats');
    if (!el) return;
    const total = plans.reduce((s, p) => s + p.active_count, 0);
    el.innerHTML = plans.map(p => {
      const isUnlimited = p.credits_per_month === null;
      return `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--border);">
          <div>
            <div style="font-size:13px;font-weight:700;color:var(--brown);">${escapeHtml(p.plan_name)}</div>
            <div style="font-size:11px;color:var(--muted);">${isUnlimited ? 'Onbeperkt' : `${p.credits_per_month} credits/maand`} · ${formatEur(p.price_cents)}/maand${p.active_count ? ` · <span class="rev-amount">samen ${formatEur(p.mrr_cents || 0)}</span>` : ''}</div>
          </div>
          <div style="text-align:right;">
            <div style="font-size:18px;font-weight:700;color:var(--brown);font-family:'Barlow Condensed',Arial,sans-serif;">${p.active_count}</div>
            <div style="font-size:11px;color:var(--muted);">leden</div>
          </div>
        </div>
      `;
    }).join('') + `<div style="padding-top:10px;display:flex;justify-content:space-between;align-items:center;">
      <span style="font-size:13px;font-weight:700;color:var(--brown);">Totaal (${total} leden)</span>
      <span class="rev-amount" style="font-size:16px;font-weight:700;color:var(--terra);">${formatEur(mrr)}/maand</span>
    </div>`;
  }

  // ─── Inzichten (GET /analytics/insights) ─────────────────────────────────
  const MONTHS_NL = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
  const DOW_NL = ['', 'ma', 'di', 'wo', 'do', 'vr', 'za', 'zo'];
  const monthLabel = ym => MONTHS_NL[parseInt(ym.slice(5), 10) - 1] + " '" + ym.slice(2, 4);
  const pctOf = (n, d) => (d > 0 ? Math.round(n / d * 100) : 0);
  const insCard = (title, body) => `<div class="table-card"><div class="table-card__header"><span class="table-card__title">${title}</span></div><div class="ins-body">${body}</div></div>`;
  const money = c => `<span class="rev-amount">${formatEur(c || 0)}</span>`;

  async function loadInsights(forwardView) {
    const el = document.getElementById('insights');
    if (!el) return;
    el.innerHTML = '<div class="loading">Laden…</div>';
    let d;
    try { d = await apiOk('/analytics/insights'); } catch (e) {
      el.innerHTML = `<p style="color:#C62828">Inzichten laden mislukt: ${escapeHtml(e.message)}</p>`;
      return;
    }
    el.innerHTML = [
      insightCohorts(d.cohorts),
      insightMemberships(d.memberships, d.openInvoices),
      insightRevenueMix(d.revenueMix),
      insightEmptySpots(forwardView || []),
      insightWaitlist(d.waitlistDemand),
      insightLeadTime(d.leadTime),
      insightCheckins(d.checkins),
      insightGiftCards(d.giftCards),
      insightDiscounts(d.discountCodes),
    ].join('');
  }

  function insightCohorts(rows) {
    if (!rows.length) return insCard('Komen nieuwe gasten terug?', '<p class="ins-note">Nog geen data.</p>');
    const today = new Date();
    const body = `<table class="ins-table"><thead><tr><th>Eerste bezoek</th><th class="num">Nieuw</th><th class="num">≤30 dgn</th><th class="num">≤90 dgn</th><th class="num">Ooit</th></tr></thead><tbody>${
      rows.map(r => {
        // Een cohort is pas "af" voor X dagen als het einde van die maand X dagen geleden is
        const monthEnd = new Date(+r.month.slice(0, 4), +r.month.slice(5), 0);
        const age = (today - monthEnd) / 86400000;
        const cell = (n, days) => age < days ? `<span style="color:var(--muted)" title="nog niet compleet">${pctOf(n, r.new_visitors)}%*</span>` : `<strong>${pctOf(n, r.new_visitors)}%</strong>`;
        return `<tr><td>${monthLabel(r.month)}</td><td class="num">${r.new_visitors}</td><td class="num">${cell(r.back_30, 30)}</td><td class="num">${cell(r.back_90, 90)}</td><td class="num">${pctOf(r.back_ever, r.new_visitors)}%</td></tr>`;
      }).join('')}</tbody></table>`;
    const withMedian = rows.filter(r => r.median_days_to_second !== null);
    const med = withMedian.length ? Math.round(withMedian.reduce((a, r) => a + r.median_days_to_second, 0) / withMedian.length) : null;
    return insCard('Komen nieuwe gasten terug?', body +
      `<div class="ins-note">Percentage nieuwe gasten dat binnen 30/90 dagen een tweede keer kwam.${med !== null ? ` Gemiddeld zit er <strong>${med} dagen</strong> tussen bezoek 1 en 2.` : ''} * = maand nog niet compleet. Stuur hierop met een follow-up kort na het eerste bezoek.</div>`);
  }

  function insightMemberships(m, open) {
    const s = m.summary;
    const conv = m.conversion;
    let body = `<div class="ins-kpis">
      <div class="ins-kpi"><strong>${s.active}</strong><span>actief</span></div>
      <div class="ins-kpi"><strong class="${s.past_due ? 'ins-warn' : ''}">${s.past_due}</strong><span>betaling open/mislukt</span></div>
      <div class="ins-kpi"><strong>${s.cancelling}</strong><span>opgezegd per einde periode</span></div>
      <div class="ins-kpi"><strong>${pctOf(conv.from_visitors, conv.total)}%</strong><span>van nieuwe leden kwam eerst los (6 mnd)</span></div>
    </div>
    <table class="ins-table"><thead><tr><th>Maand</th><th class="num">Nieuw</th><th class="num">Gestopt</th><th class="num">Netto</th></tr></thead><tbody>${
      m.perMonth.map(r => `<tr><td>${monthLabel(r.month)}</td><td class="num">${r.started}</td><td class="num">${r.ended}</td><td class="num"><strong>${r.started - r.ended >= 0 ? '+' : ''}${r.started - r.ended}</strong></td></tr>`).join('')
    }</tbody></table>`;
    if (open === null) {
      body += '<div class="ins-note">Openstaande facturen konden niet bij Stripe worden opgehaald.</div>';
    } else {
      const late = open.filter(i => i.days_open >= 5);
      body += `<div style="margin-top:14px;font-weight:700;">Facturen 5+ dagen open</div>` + (late.length
        ? `<table class="ins-table"><tbody>${late.map(i => `<tr><td>${escapeHtml(i.name)}<div style="font-size:11px;color:var(--muted)">${escapeHtml(i.email || '')}</div></td><td class="num">${money(i.amount_cents)}</td><td class="num ${i.days_open >= 10 ? 'ins-warn' : ''}">${i.days_open} dgn${i.attempts > 1 ? ` · ${i.attempts} pogingen` : ''}</td></tr>`).join('')}</tbody></table>`
        : '<div class="ins-note" style="margin-top:4px;">Geen. SEPA-incasso\'s duren normaal tot ongeveer 5 werkdagen.</div>');
    }
    if (m.lowUse.length) {
      body += `<div style="margin-top:14px;font-weight:700;">Weinig gebruik deze periode</div>
        <table class="ins-table"><tbody>${m.lowUse.map(u => `<tr><td>${escapeHtml(u.name)}<div style="font-size:11px;color:var(--muted)">${escapeHtml(u.plan_name)} · periode ${u.period_pct}% voorbij</div></td><td class="num">${String(u.credits_remaining).replace('.', ',')} van ${u.credits_per_month} over</td><td class="num" style="color:var(--muted)">${u.last_visit ? 'laatst ' + formatDate(String(u.last_visit).slice(0, 10)) : 'nog niet geweest'}</td></tr>`).join('')}</tbody></table>
        <div class="ins-note">Leden die hun credits laten liggen zeggen vaker op. Een persoonlijk berichtje of een uitnodiging helpt.</div>`;
    }
    return insCard('Memberships', body);
  }

  function insightRevenueMix(mix) {
    const parts = [
      ['tickets', 'Losse sauna-tickets'], ['memberships', 'Memberships'], ['punch_passes', 'Strippenkaarten'],
      ['gift_cards', 'Cadeaubonnen'], ['kantine', 'Kantine-diners'], ['custom', 'Overig (bijv. massage)'],
    ];
    const total = p => parts.reduce((a, [k]) => a + (mix[p][k] || 0), 0);
    const cur = total('current'), prev = total('previous');
    const diff = prev > 0 ? Math.round((cur - prev) / prev * 100) : null;
    const rows = parts.filter(([k]) => mix.current[k] || mix.previous[k]).map(([k, label]) => {
      const c = mix.current[k] || 0;
      return `<tr><td>${label}<div class="ins-bar"><div style="width:${pctOf(c, cur)}%"></div></div></td><td class="num">${money(c)}</td><td class="num" style="color:var(--muted)">${money(mix.previous[k] || 0)}</td></tr>`;
    }).join('');
    const perVisit = mix.current.visitors > 0 ? Math.round(cur / mix.current.visitors) : 0;
    return insCard('Omzetmix (laatste 30 dagen)', `
      <div class="ins-kpis">
        <div class="ins-kpi"><strong class="rev-amount">${formatEur(cur)}</strong><span>totaal${diff !== null ? ` · ${diff >= 0 ? '+' : ''}${diff}% t.o.v. 30 dagen ervoor` : ''}</span></div>
        <div class="ins-kpi"><strong>${mix.current.visitors}</strong><span>saunabezoeken</span></div>
        <div class="ins-kpi"><strong class="rev-amount">${formatEur(perVisit)}</strong><span>omzet per bezoek</span></div>
      </div>
      <table class="ins-table"><thead><tr><th></th><th class="num">30 dgn</th><th class="num">ervoor</th></tr></thead><tbody>${rows || '<tr><td colspan="3">Nog geen omzet.</td></tr>'}</tbody></table>
      <div class="ins-note">Incl. btw. Kantine-diners staan apart: als dat geld naar Kantine gaat, is het geen SOKI-omzet. Omzet per bezoek is alle omzet gedeeld door het aantal bezoeken.</div>`);
  }

  function insightEmptySpots(slots) {
    const today = nlDate(new Date());
    const in7 = nlDate(new Date(Date.now() + 7 * 86400000));
    const week = slots.filter(s => String(s.date).slice(0, 10) <= in7 && String(s.date).slice(0, 10) >= today && s.capacity > 0);
    const free = week.reduce((a, s) => a + Math.max(0, s.capacity - s.booked), 0);
    const cap = week.reduce((a, s) => a + s.capacity, 0);
    const emptiest = week.filter(s => s.booked / s.capacity < 0.4)
      .sort((a, b) => a.booked / a.capacity - b.booked / b.capacity).slice(0, 8);
    const body = `<div class="ins-kpis">
        <div class="ins-kpi"><strong>${free}</strong><span>vrije plekken komende 7 dagen</span></div>
        <div class="ins-kpi"><strong>${pctOf(cap - free, cap)}%</strong><span>al gevuld</span></div>
      </div>` + (emptiest.length
      ? `<table class="ins-table"><thead><tr><th>Onder 40% gevuld</th><th class="num">Geboekt</th></tr></thead><tbody>${emptiest.map(s => {
          const d = new Date(String(s.date).slice(0, 10) + 'T12:00:00').toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' });
          return `<tr><td>${d} ${escapeHtml(s.start_time)} · ${escapeHtml(s.session_name)}</td><td class="num">${s.booked}/${s.capacity}</td></tr>`;
        }).join('')}</tbody></table>
        <div class="ins-note">Kandidaten voor een story, een mail aan je lijst of de Community Rate.</div>`
      : '<div class="ins-note">Alle sessies zijn minstens 40% gevuld.</div>');
    return insCard('Lege plekken deze week', body);
  }

  function insightWaitlist(rows) {
    const body = rows.length
      ? `<table class="ins-table"><thead><tr><th>Moment</th><th class="num">Sessies</th><th class="num">Wachtenden</th></tr></thead><tbody>${rows.map(r => `<tr><td>${DOW_NL[r.dow]} ${escapeHtml(r.start_time)} · ${escapeHtml(r.session_name)}</td><td class="num">${r.slots}</td><td class="num"><strong>${r.people}</strong></td></tr>`).join('')}</tbody></table>
        <div class="ins-note">Personen op de wachtlijst per vast moment (90 dagen terug t/m komende 30). Waar dit steeds terugkomt, loont een extra sessie.</div>`
      : '<div class="ins-note">Geen wachtlijsten in deze periode.</div>';
    return insCard('Vraag op de wachtlijst', body);
  }

  function insightLeadTime(l) {
    const buckets = [['lt_1d', 'binnen 24 uur'], ['d1_3', '1 tot 3 dagen'], ['d3_7', '3 tot 7 dagen'], ['w1_2', '1 tot 2 weken'], ['gt_2w', 'meer dan 2 weken']];
    const total = buckets.reduce((a, [k]) => a + (l[k] || 0), 0);
    if (!total) return insCard('Hoe ver vooruit wordt er geboekt?', '<div class="ins-note">Nog geen data.</div>');
    const med = l.median_hours;
    const medTxt = med === null ? '' : med < 48 ? `${Math.max(1, med)} uur` : `${Math.round(med / 24)} dagen`;
    return insCard('Hoe ver vooruit wordt er geboekt?', `
      <table class="ins-table"><tbody>${buckets.map(([k, label]) => `<tr><td>${label}<div class="ins-bar"><div style="width:${pctOf(l[k], total)}%"></div></div></td><td class="num"><strong>${pctOf(l[k], total)}%</strong></td></tr>`).join('')}</tbody></table>
      <div class="ins-note">Bezoekers van de laatste 90 dagen${medTxt ? `; de helft boekt minder dan <strong>${medTxt}</strong> van tevoren` : ''}. Zo weet je hoe kort voor een sessie promotie nog werkt.</div>`);
  }

  function insightCheckins(rows) {
    if (!rows.length) return insCard('Check-ins', '<div class="ins-note">Nog geen data.</div>');
    const booked = rows.reduce((a, r) => a + r.booked, 0), cin = rows.reduce((a, r) => a + r.checked_in, 0);
    return insCard('Check-ins', `
      <table class="ins-table"><thead><tr><th>Week</th><th class="num">Geboekt</th><th class="num">Ingecheckt</th></tr></thead><tbody>${rows.map(r => `<tr><td>${r.week.slice(5)}</td><td class="num">${r.booked}</td><td class="num"><strong>${pctOf(r.checked_in, r.booked)}%</strong></td></tr>`).join('')}</tbody></table>
      <div class="ins-note">Totaal ${pctOf(cin, booked)}% ingecheckt. Een laag percentage kan no-shows betekenen, maar ook dat er niet gescand of afgevinkt wordt. Pas als bijna iedereen wordt ingecheckt, zegt dit iets over no-shows.</div>`);
  }

  function insightGiftCards(g) {
    return insCard('Cadeaubonnen', `
      <div class="ins-kpis">
        <div class="ins-kpi"><strong class="rev-amount">${formatEur(g.outstanding_cents)}</strong><span>openstaand saldo (${g.outstanding_count} bonnen)</span></div>
        <div class="ins-kpi"><strong class="rev-amount">${formatEur(g.expiring_60d_cents)}</strong><span>verloopt binnen 60 dagen</span></div>
        <div class="ins-kpi"><strong>${pctOf(g.redeemed_12m_cents, g.sold_12m_cents)}%</strong><span>van de verkoop (12 mnd) al besteed</span></div>
      </div>
      <div class="ins-note">Het openstaande saldo zijn bezoeken die nog komen: al betaald, maar de plek moet nog geleverd worden. Een herinnering aan bonnen die bijna verlopen brengt mensen binnen.</div>`);
  }

  function insightDiscounts(rows) {
    const body = rows.length
      ? `<table class="ins-table"><thead><tr><th>Code</th><th class="num">Gebruikt</th><th class="num">Nieuwe klanten</th><th class="num">Omzet</th></tr></thead><tbody>${rows.map(r => `<tr><td>${escapeHtml(r.code)}${r.is_active ? '' : ' <span style="color:var(--muted);font-size:11px;">(uit)</span>'}</td><td class="num">${r.uses}</td><td class="num">${r.new_customers}</td><td class="num">${money(r.revenue_cents)}</td></tr>`).join('')}</tbody></table>
        <div class="ins-note">Nieuwe klanten = mensen voor wie dit de eerste boeking was. Zo zie je welke actie echt nieuwe gasten oplevert.</div>`
      : '<div class="ins-note">Nog geen kortingscodes gebruikt.</div>';
    return insCard('Kortingscodes', body);
  }

  // ─── Bookings ─────────────────────────────────────────────────────────────
  let bookingsReq = 0;
  async function loadBookings() {
    // Standaard vanaf vandaag: zonder filter kwamen alle boekingen ooit binnen,
    // oudste eerst. Leegmaken van het veld toont weer alles.
    const fromEl = document.getElementById('filter-from');
    if (!fromEl.dataset.defaulted) {
      fromEl.dataset.defaulted = '1';
      if (!fromEl.value) fromEl.value = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam' }).format(new Date());
    }
    const from   = fromEl.value;
    const to     = document.getElementById('filter-to').value;
    const status = document.getElementById('filter-status').value;

    let qs = '';
    if (from)   qs += '&from=' + from;
    if (to)     qs += '&to=' + to;
    if (status) qs += '&status=' + status;
    qs = qs ? '?' + qs.slice(1) : '';

    // Export via fetch met Authorization-header (token hoort niet in de URL)
    const exportBtn = document.getElementById('export-btn');
    exportBtn.dataset.qs = qs;
    if (!exportBtn.dataset.bound) {
      exportBtn.dataset.bound = '1';
      exportBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        try {
          const res = await fetch('/api/admin/bookings/export.csv' + (exportBtn.dataset.qs || ''), {
            headers: { 'Authorization': 'Bearer ' + adminToken },
          });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'boekingen.csv';
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
        } catch (err) {
          alert('CSV-export mislukt: ' + err.message);
        }
      });
    }

    const reqId = ++bookingsReq;
    let bookings;
    try { bookings = await api('/bookings' + qs); } catch { return; }
    if (reqId !== bookingsReq) return;
    const tbody = document.getElementById('bookings-table-body');

    if (!Array.isArray(bookings)) {
      tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;color:#C62828;padding:24px">' + escapeHtml((bookings && bookings.error) || 'Fout bij laden van boekingen.') + '</td></tr>';
      return;
    }
    if (!bookings.length) {
      tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;color:var(--muted);padding:24px">Geen boekingen gevonden.</td></tr>';
      return;
    }

    lastBookings = bookings;
    tbody.innerHTML = bookings.map(b => `
      <tr>
        <td>${b.id}</td>
        <td>
          <div style="font-weight:600">${escapeHtml(b.customer_name)}</div>
          <div style="font-size:12px;color:var(--muted)">${escapeHtml(b.customer_email)}</div>
        </td>
        <td>${escapeHtml(b.session_name)}</td>
        <td>${formatDate(b.date)}</td>
        <td>${b.start_time}–${b.end_time}</td>
        <td>${b.group_size}</td>
        <td>${formatBookingPayment(b)}${Number(b.refunded_cents) > 0 ? `<div style="font-size:11px;color:#B23A0F">↩ ${formatEur(b.refunded_cents)} terugbetaald${b.kantine_refunded ? ' (incl. diner)' : ''}</div>` : (b.kantine_refunded ? '<div style="font-size:11px;color:#B23A0F">↩ diner terugbetaald</div>' : '')}${b.discount_code ? `<div style="font-size:11px;color:var(--muted)">🏷️ ${escapeHtml(b.discount_code)}</div>` : ''}</td>
        <td>${statusBadge(b.status, b.cancel_reason)}</td>
        <td>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${b.status === 'confirmed' && isAdminUser
            ? `<button class="btn btn--outline btn--sm" onclick="openMoveBooking(${b.id})">Verzetten</button>`
            : ''}
          ${b.status === 'confirmed' && isAdminUser && b.stripe_payment_intent_id && b.stripe_payment_status === 'succeeded'
            ? `<button class="btn btn--outline btn--sm" onclick="openPayback(${b.id})">Terugbetalen</button>`
            : ''}
          ${b.status !== 'cancelled' && isAdminUser
            ? `<button class="btn btn--danger btn--sm" onclick="cancelBooking(${b.id})">Annuleren</button>`
            : ''}
          </div>
        </td>
      </tr>
    `).join('');
  }

  document.getElementById('filter-apply').addEventListener('click', loadBookings);

  // ─── Terugbetalen zonder annuleren (bijv. na afloop) ───────────────────────
  let paybackBooking = null;
  window.openPayback = function (id) {
    paybackBooking = lastBookings.find(b => b.id === id);
    if (!paybackBooking) return;
    const b = paybackBooking;
    const kantine = Number(b.kantine_addon_cents) || 0;
    const already = Number(b.refunded_cents) || 0;
    document.getElementById('payback-current').textContent =
      '#' + b.id + ' · ' + b.customer_name + ' · ' + b.session_name + ', ' + formatDate(b.date) + ' ' + b.start_time +
      (already > 0 ? ' · al terugbetaald: ' + formatEur(already) : '');
    const opts = [];
    if (kantine > 0 && !b.kantine_refunded)
      opts.push(['kantine', 'Alleen het Kantine-diner (' + formatEur(kantine) + ') - gaat ook van de Kantine-aantallen af']);
    opts.push(['full', 'Alles wat nog niet is terugbetaald' + (kantine > 0 && !b.kantine_refunded ? ' (incl. diner)' : '')]);
    opts.push(['amount', 'Eigen bedrag']);
    document.getElementById('payback-options').innerHTML = opts.map((o, i) =>
      `<label style="display:flex;gap:8px;align-items:flex-start;font-size:14px;cursor:pointer">
        <input type="radio" name="payback-mode" value="${o[0]}" ${i === 0 ? 'checked' : ''} style="width:auto;margin-top:3px"> ${escapeHtml(o[1])}
      </label>`).join('');
    document.getElementById('payback-kantine-wrap').style.display = kantine > 0 && !b.kantine_refunded ? 'flex' : 'none';
    document.getElementById('payback-kantine').checked = false;
    document.getElementById('payback-amount').value = '';
    document.getElementById('payback-error').textContent = '';
    updatePaybackMode();
    document.getElementById('payback-modal').classList.add('open');
  };
  function updatePaybackMode() {
    const sel = document.querySelector('input[name="payback-mode"]:checked');
    document.getElementById('payback-amount-wrap').style.display = sel && sel.value === 'amount' ? 'block' : 'none';
  }
  document.getElementById('payback-options').addEventListener('change', updatePaybackMode);
  document.getElementById('payback-cancel').addEventListener('click', () =>
    document.getElementById('payback-modal').classList.remove('open'));
  document.getElementById('payback-save').addEventListener('click', async () => {
    const b = paybackBooking;
    const sel = document.querySelector('input[name="payback-mode"]:checked');
    const err = document.getElementById('payback-error');
    if (!b || !sel) return;
    const body = { mode: sel.value };
    if (sel.value === 'amount') {
      body.amount_cents = Math.round(parseFloat(document.getElementById('payback-amount').value || '0') * 100);
      body.remove_kantine = document.getElementById('payback-kantine').checked;
      if (!(body.amount_cents > 0)) { err.textContent = 'Vul een bedrag in.'; return; }
    }
    const label = sel.value === 'kantine' ? 'het Kantine-diner' : sel.value === 'full' ? 'alles wat nog openstaat' : formatEur(body.amount_cents);
    if (!confirm('Weet je zeker dat je ' + label + ' wilt terugbetalen aan ' + b.customer_name + '? Dit kan niet ongedaan worden gemaakt.')) return;
    const btn = document.getElementById('payback-save');
    btn.disabled = true;
    err.textContent = '';
    try {
      const r = await api('/bookings/' + b.id + '/refund', { method: 'POST', body: JSON.stringify(body) });
      btn.disabled = false;
      if (!r.ok) { err.textContent = r.error || 'Terugbetalen mislukt.'; return; }
      document.getElementById('payback-modal').classList.remove('open');
      alert(formatEur(r.refunded_cents) + ' is terugbetaald via Stripe.' + (r.kantine_removed ? ' Het diner telt niet meer mee bij Kantine.' : ''));
      loadBookings();
    } catch {
      btn.disabled = false;
      err.textContent = 'Terugbetalen mislukt.';
    }
  });

  // ─── Boeking verzetten ────────────────────────────────────────────────────
  // Kies een komend slot (90 dagen vooruit); de betaling blijft ongewijzigd,
  // een prijsverschil verrekent de admin zelf.
  var lastBookings = [];
  let moveBooking = null;
  let moveSlots = [];

  function localYmd(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  window.openMoveBooking = async function (id) {
    moveBooking = lastBookings.find(b => b.id === id);
    if (!moveBooking) return;
    const modal = document.getElementById('move-modal');
    const sel = document.getElementById('move-slot-select');
    document.getElementById('move-error').textContent = '';
    document.getElementById('move-modal-info').textContent = '';
    document.getElementById('move-notify').checked = true;
    document.getElementById('move-modal-current').textContent =
      '#' + moveBooking.id + ' · ' + moveBooking.customer_name + ' · ' + moveBooking.group_size + ' pers. · nu: ' +
      moveBooking.session_name + ', ' + formatDate(moveBooking.date) + ' ' + moveBooking.start_time + '–' + moveBooking.end_time;
    sel.innerHTML = '<option value="">Laden…</option>';
    modal.classList.add('open');

    const today = new Date();
    const until = new Date(); until.setDate(until.getDate() + 90);
    const nowStr = localYmd(today) + ' ' + String(today.getHours()).padStart(2, '0') + ':' + String(today.getMinutes()).padStart(2, '0');
    try {
      const slots = await api('/slots?from=' + localYmd(today) + '&to=' + localYmd(until));
      moveSlots = (Array.isArray(slots) ? slots : [])
        .filter(s => !s.is_cancelled && s.id !== moveBooking.time_slot_id && (String(s.date).slice(0, 10) + ' ' + s.start_time) > nowStr)
        .sort((a, b) => (String(a.date).slice(0, 10) + a.start_time).localeCompare(String(b.date).slice(0, 10) + b.start_time));
    } catch {
      moveSlots = [];
    }
    if (!moveSlots.length) {
      sel.innerHTML = '<option value="">Geen komende slots gevonden</option>';
      return;
    }
    sel.innerHTML = '<option value="">Kies een slot…</option>' + moveSlots.map(s => {
      const free = (s.max_capacity || s.type_capacity) - s.booked;
      const label = formatDate(s.date) + ' ' + s.start_time + '–' + s.end_time + ' · ' + s.session_name +
        (s.edition ? ' (' + s.edition + ')' : '') + (s.is_private ? ' · privé' : '') +
        ' · ' + (free > 0 ? free + ' vrij' : 'vol');
      return `<option value="${s.id}">${escapeHtml(label)}</option>`;
    }).join('');
  };

  document.getElementById('move-slot-select').addEventListener('change', () => {
    const info = document.getElementById('move-modal-info');
    const s = moveSlots.find(x => x.id === parseInt(document.getElementById('move-slot-select').value));
    if (!s || !moveBooking) { info.textContent = ''; return; }
    const notes = [];
    const free = (s.max_capacity || s.type_capacity) - s.booked;
    if (moveBooking.group_size > free) notes.push('⚠️ Niet genoeg plek (' + Math.max(0, free) + ' vrij voor ' + moveBooking.group_size + ' pers.). Je kunt straks bewust overboeken.');
    if (s.session_name !== moveBooking.session_name) notes.push('Ander sessietype (' + s.session_name + ').');
    const credits = parseFloat(moveBooking.credits_used) || 0;
    // Kantine combi gaat mee met de boeking: alleen het sessiedeel vergelijken
    const addon = Number(moveBooking.kantine_addon_cents) || 0;
    if (!s.is_private && credits <= 0) {
      const newPrice = Number(s.price_cents) * moveBooking.group_size;
      const paidSession = Number(moveBooking.total_cents) - addon;
      if (newPrice !== paidSession)
        notes.push('Prijsverschil sessie: betaald ' + formatEur(paidSession) + (addon ? ' (excl. Kantine combi)' : '') +
          ', nieuw slot kost ' + formatEur(newPrice) + (moveBooking.discount_code ? ' (er is korting gebruikt: ' + moveBooking.discount_code + ')' : '') +
          '. De betaling blijft ongewijzigd, verreken het verschil zelf.');
    }
    if (addon > 0)
      notes.push('Kantine combi (' + formatEur(addon) + ') gaat mee naar de nieuwe datum; de QR-code werkt bij Kantine op de nieuwe avond.');
    info.textContent = notes.join(' ');
  });

  document.getElementById('move-modal-cancel').addEventListener('click', () => {
    document.getElementById('move-modal').classList.remove('open');
  });

  async function submitMove(force) {
    const slotId = parseInt(document.getElementById('move-slot-select').value);
    const err = document.getElementById('move-error');
    if (!slotId) { err.textContent = 'Kies eerst een slot.'; return; }
    const btn = document.getElementById('move-modal-save');
    btn.disabled = true;
    err.textContent = '';
    try {
      const notify = document.getElementById('move-notify').checked;
      const r = await api('/bookings/' + moveBooking.id + '/move', {
        method: 'PATCH',
        body: JSON.stringify({ slot_id: slotId, notify, force }),
      });
      if (r.code === 'NO_CAPACITY' || r.code === 'PRIVATE') {
        btn.disabled = false;
        if (confirm(r.error + (r.code === 'NO_CAPACITY' ? '\n\nToch verzetten en het slot overboeken?' : '\n\nToch verzetten?'))) submitMove(true);
        return;
      }
      if (!r.ok) { err.textContent = r.error || 'Verzetten mislukt.'; btn.disabled = false; return; }
      document.getElementById('move-modal').classList.remove('open');
      btn.disabled = false;
      const parts = ['Boeking #' + moveBooking.id + ' is verzet.'];
      parts.push(notify ? (r.emailed ? 'De klant heeft een mail ontvangen.' : '⚠️ De mail aan de klant is niet gelukt, laat het de klant zelf weten.') : 'Er is geen mail gestuurd.');
      if (r.overbooked) parts.push('Let op: het nieuwe slot is nu overboekt.');
      alert(parts.join(' '));
      loadBookings();
    } catch {
      err.textContent = 'Verzetten mislukt.';
      btn.disabled = false;
    }
  }
  document.getElementById('move-modal-save').addEventListener('click', () => submitMove(false));

  // Driekeuze: met terugbetaling / zonder / toch niet annuleren. Resolvet met
  // true, false of null (afgebroken), zodat "weg klikken" nooit stilletjes een
  // annulering zonder refund wordt.
  function showRefundChoice(id) {
    return new Promise(resolve => {
      const modal = document.getElementById('refund-modal');
      document.getElementById('refund-modal-body').textContent =
        'Boeking #' + id + ' annuleren. Met terugbetaling: geld, credits en cadeaubonsaldo gaan terug naar de klant (SOKI annuleert). ' +
        'Zonder terugbetaling: voor een no-show of een annulering binnen 24 uur volgens de voorwaarden.';
      const done = val => { modal.classList.remove('open'); cleanup(); resolve(val); };
      const onYes = () => done(true), onNo = () => done(false), onAbort = () => done(null);
      const onKey = e => { if (e.key === 'Escape') done(null); };
      const cleanup = () => {
        document.getElementById('refund-modal-yes').removeEventListener('click', onYes);
        document.getElementById('refund-modal-no').removeEventListener('click', onNo);
        document.getElementById('refund-modal-abort').removeEventListener('click', onAbort);
        document.removeEventListener('keydown', onKey);
      };
      document.getElementById('refund-modal-yes').addEventListener('click', onYes);
      document.getElementById('refund-modal-no').addEventListener('click', onNo);
      document.getElementById('refund-modal-abort').addEventListener('click', onAbort);
      document.addEventListener('keydown', onKey);
      modal.classList.add('open');
    });
  }

  window.cancelBooking = async function (id) {
    const withRefund = await showRefundChoice(id);
    if (withRefund === null) return;
    (async () => {
        let r;
        try {
          r = await apiOk('/bookings/' + id + '/cancel', { method: 'PATCH', body: JSON.stringify({ refund: withRefund }) });
        } catch (e) {
          alert('Annuleren mislukt: ' + (e.message === 'Booking is already cancelled' ? 'deze boeking is al geannuleerd.' : e.message));
          loadBookings();
          return;
        }
        const parts = [];
        if (r.refunded) parts.push(formatEur(r.refunded_cents) + ' teruggestort via Stripe');
        if (r.already_refunded) parts.push('betaling was al eerder terugbetaald via Stripe');
        if (r.payment_processing) parts.push('betaling is nog in verwerking (SEPA/iDEAL): wordt automatisch terugbetaald zodra die binnen is');
        if (r.refund_failed) parts.push('⚠️ LET OP: terugbetaling via Stripe is MISLUKT - controleer het Stripe-dashboard en betaal zo nodig handmatig terug');
        if (r.refund_skipped) parts.push('zonder terugbetaling (op jouw keuze)');
        if (Number(r.credits_restored) > 0) parts.push(Number(r.credits_restored) + ' credit(s) teruggezet');
        if (Number(r.gift_restored_cents) > 0) parts.push(formatEur(r.gift_restored_cents) + ' teruggezet op cadeaubon');
        alert('Boeking geannuleerd. ' + (parts.length ? parts.join(' · ') + '.' : 'Geen terugbetaling van toepassing (geen online betaling).') + (r.emailed === false ? ' ⚠️ De annuleringsmail kon niet worden verstuurd.' : ' De klant heeft een mail ontvangen.'));
        loadBookings();
    })();
  };

  // ─── Slots ────────────────────────────────────────────────────────────────
  async function loadSlots() {
    // Standaard vanaf vandaag (anders alle slots ooit); leegmaken toont alles
    const slotFromEl = document.getElementById('slot-filter-from');
    if (!slotFromEl.dataset.defaulted) {
      slotFromEl.dataset.defaulted = '1';
      if (!slotFromEl.value) slotFromEl.value = nlDate(new Date());
    }
    const from = slotFromEl.value;
    const to   = document.getElementById('slot-filter-to').value;
    let qs = '';
    if (from) qs += '&from=' + from;
    if (to)   qs += '&to=' + to;
    qs = qs ? '?' + qs.slice(1) : '';

    const slots = await api('/slots' + qs);
    const tbody = document.getElementById('slots-table-body');

    if (!slots.length) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:24px">Geen slots gevonden.</td></tr>';
      return;
    }

    tbody.innerHTML = slots.map(s => {
      const wCount = s.waitlist_count || 0;
      const wBadge = wCount > 0
        ? `<span title="Op wachtlijst" style="display:inline-flex;align-items:center;gap:3px;background:#FFF3E0;color:#E65100;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:4px;">⏳ ${wCount}</span>`
        : '';
      const pBadge = s.is_private
        ? '<span title="Privéverhuur - alleen via directe link" style="display:inline-flex;align-items:center;background:#EDE7F6;color:#4527A0;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:4px;">Privé</span>'
        : '';
      const fBadge = !s.is_private && s.price_cents === 0
        ? '<span title="Gratis sessie" style="display:inline-flex;align-items:center;background:#E8F5E9;color:#2E7D32;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:4px;">Gratis</span>'
        : '';
      const eBadge = s.edition
        ? `<span title="Speciale editie" style="display:inline-flex;align-items:center;background:#FDE7DC;color:#B23A0F;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:4px;">✨ ${escapeHtml(s.edition)}</span>`
        : '';
      // Eigen prijs (special of afwijkende prijs) zichtbaar in de lijst
      const priceBadge = !s.is_private && s.slot_price_cents != null && s.slot_price_cents > 0
        ? `<span title="Eigen prijs per persoon" style="display:inline-flex;align-items:center;background:#FFF8E1;color:#7A5A00;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:4px;">€${(s.slot_price_cents / 100).toFixed(2).replace('.', ',')}</span>`
        : '';
      const cBadge = s.booking_closed && !s.is_cancelled
        ? '<span title="Online boeken is dicht voor publiek" style="display:inline-flex;align-items:center;background:#FFEBEE;color:#C62828;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:4px;">🔒 Boeken dicht</span>'
        : '';
      return `
      <tr>
        <td>${s.id}</td>
        <td>${escapeHtml(s.session_name)}${eBadge}${priceBadge}${pBadge}${fBadge}${cBadge}</td>
        <td>${formatDate(s.date)}</td>
        <td>${s.start_time}</td>
        <td>${s.end_time}</td>
        <td>${s.max_capacity || s.type_capacity}</td>
        <td>${s.booked}${wBadge}</td>
        <td style="display:flex;gap:6px;flex-wrap:wrap">
          ${isAdminUser ? `<button class="btn btn--outline btn--sm" onclick="editSlot(${s.id})">Bewerken</button>` : ''}
          ${isAdminUser && !s.is_cancelled && !s.is_private
            ? `<button class="btn btn--outline btn--sm" onclick="toggleSlotBooking(${s.id}, ${!s.booking_closed})">${s.booking_closed ? 'Boeken openzetten' : 'Boeken dichtzetten'}</button>`
            : ''}
          ${s.is_private && !s.is_cancelled
            ? `<button class="btn btn--outline btn--sm" onclick="copySlotLink(${s.id}, this)">Kopieer link</button>`
            : ''}
          ${s.is_cancelled
            ? '<span style="font-size:12px;color:var(--muted)">Geannuleerd</span>'
            : (isAdminUser ? `<button class="btn btn--danger btn--sm" onclick="cancelSlot(${s.id})">Annuleren</button>` : '')}
        </td>
      </tr>`;
    }).join('');
  }

  document.getElementById('slot-filter-apply').addEventListener('click', loadSlots);

  // ─── Session types ────────────────────────────────────────────────────────
  function typeOptions() {
    return sessionTypes.map(t =>
      `<option value="${t.id}">${escapeHtml(t.name)}${t.is_custom && t.is_active === false ? ' (inactief)' : ''}</option>`
    ).join('');
  }

  async function loadSessionTypes() {
    sessionTypes = await api('/session-types');
    document.getElementById('slot-session-type').innerHTML = typeOptions();
    renderCustomTypes();
  }

  // ─── Custom sessietypes (bijv. massages) ──────────────────────────────────
  function renderCustomTypes() {
    const body = document.getElementById('custom-types-body');
    const custom = sessionTypes.filter(t => t.is_custom);
    if (!custom.length) {
      body.innerHTML = '<tr><td colspan="7" style="color:var(--muted);font-size:13px">Nog geen custom types. Klik op "+ Custom type" om er een te maken.</td></tr>';
      return;
    }
    body.innerHTML = custom.map(t => `
      <tr>
        <td><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${escapeHtml(t.color || '#8C5A44')};margin-right:6px"></span><strong>${escapeHtml(t.name)}</strong>
          ${t.description_nl || t.description ? `<div style="font-size:12px;color:var(--muted);max-width:340px">${escapeHtml(t.description_nl || t.description)}</div>` : ''}</td>
        <td>${t.duration_min} min</td>
        <td>${t.external_url ? '-' : '€' + (t.price_cents / 100).toFixed(2).replace('.', ',')}</td>
        <td>${t.external_url ? '-' : t.max_capacity}</td>
        <td>${t.external_url ? `<a href="${escapeHtml(t.external_url)}" target="_blank" rel="noopener">Externe link ↗</a>` : 'Bij SOKI'}</td>
        <td>${t.is_active === false ? '<span style="color:var(--muted)">Inactief</span>' : 'Actief'}</td>
        <td><button class="btn btn--outline btn--sm" data-edit-type="${t.id}">Bewerken</button></td>
      </tr>`).join('');
    body.querySelectorAll('[data-edit-type]').forEach(b =>
      b.addEventListener('click', () => openTypeModal(sessionTypes.find(t => t.id === +b.dataset.editType))));
  }

  function openTypeModal(type) {
    const f = (id) => document.getElementById(id);
    f('type-modal-title').textContent = type ? 'Custom type bewerken' : 'Custom type toevoegen';
    f('type-id').value       = type ? type.id : '';
    f('type-name').value     = type ? type.name : '';
    f('type-desc-nl').value  = type ? (type.description_nl || '') : '';
    f('type-desc-en').value  = type ? (type.description || '') : '';
    f('type-duration').value = type ? type.duration_min : 60;
    f('type-price').value    = type ? (type.price_cents / 100) : 0;
    f('type-capacity').value = type ? type.max_capacity : 1;
    f('type-url').value      = type ? (type.external_url || '') : '';
    f('type-color').value    = type && /^#[0-9a-f]{6}$/i.test(type.color || '') ? type.color : '#8C5A44';
    f('type-active').checked = type ? type.is_active !== false : true;
    f('type-error').textContent = '';
    f('type-modal').classList.add('open');
    f('type-name').focus();
  }

  document.getElementById('add-type-btn').addEventListener('click', () => openTypeModal(null));
  document.getElementById('type-modal-cancel').addEventListener('click', () =>
    document.getElementById('type-modal').classList.remove('open'));
  document.getElementById('type-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = (id) => document.getElementById(id);
    const id = f('type-id').value;
    const descNl = f('type-desc-nl').value.trim();
    const payload = {
      name:           f('type-name').value.trim(),
      description_nl: descNl,
      description:    f('type-desc-en').value.trim(),
      duration_min:   parseInt(f('type-duration').value),
      price_cents:    Math.round(parseFloat(f('type-price').value || '0') * 100),
      max_capacity:   parseInt(f('type-capacity').value),
      external_url:   f('type-url').value.trim(),
      color:          f('type-color').value,
      is_active:      f('type-active').checked,
    };
    f('type-modal-save').disabled = true;
    let res;
    try { res = await api(id ? `/session-types/${id}` : '/session-types', { method: id ? 'PUT' : 'POST', body: JSON.stringify(payload) }); }
    catch (err) { res = null; }
    f('type-modal-save').disabled = false;
    if (!res || res.error) { f('type-error').textContent = (res && res.error) || 'Opslaan mislukt.'; return; }
    f('type-modal').classList.remove('open');
    await loadSessionTypes();
  });

  // ─── Slot modal ───────────────────────────────────────────────────────────
  document.getElementById('add-slot-btn').addEventListener('click', () => openSlotModal());
  document.getElementById('slot-modal-cancel').addEventListener('click', closeSlotModal);

  // Duurcontrole: waarschuw als start/eind niet overeenkomt met de
  // standaardduur van het sessietype; wegklikbaar voor uitzonderingen.
  let durationOverride = false;

  // "Special": los sessietype voor eenmalige sessies (naam/prijs/capaciteit per
  // slot, geen vaste duur, niet met credits te boeken)
  function isSpecialType(type) {
    return !!type && /^special$/i.test(String(type.name || '').trim());
  }
  function updateSlotSpecialUI() {
    const type = sessionTypes.find(t => t.id === +document.getElementById('slot-session-type').value);
    const special = isSpecialType(type);
    document.getElementById('slot-special-box').style.display = special ? 'block' : 'none';
    document.getElementById('slot-edition-label').textContent = special
      ? 'Naam van de special (verplicht - zo staat hij op de site en in de mail)'
      : 'Speciale editie (optioneel - zichtbaar als label op de site en in de mail)';
    document.getElementById('slot-edition').placeholder = special ? 'bijv. Aufguss mini masterclass' : 'bijv. Singles edition';
    document.getElementById('slot-edition-hint').textContent = special
      ? 'Op de site verschijnt "Special" met daaronder deze naam, in beide talen.'
      : 'Wordt letterlijk getoond, in beide talen. Leeg laten = gewone sessie.';
    document.getElementById('slot-price-label').textContent = special
      ? 'Prijs per persoon (€) - verplicht'
      : 'Prijs per persoon (€) - leeg = standaard van het type';
    document.getElementById('slot-price').placeholder = special ? 'bijv. 35' : 'Standaard';
  }
  document.getElementById('slot-session-type').addEventListener('change', updateSlotSpecialUI);

  function slotDurationMismatch() {
    const type  = sessionTypes.find(t => t.id === +document.getElementById('slot-session-type').value);
    const start = document.getElementById('slot-start').value;
    const end   = document.getElementById('slot-end').value;
    if (!type || !type.duration_min || !start || !end || isSpecialType(type)) return null;
    const mins = (parseInt(end.slice(0, 2), 10) * 60 + parseInt(end.slice(3, 5), 10))
               - (parseInt(start.slice(0, 2), 10) * 60 + parseInt(start.slice(3, 5), 10));
    if (mins <= 0 || mins === type.duration_min) return null;
    return { mins, type };
  }
  function updateDurationWarning() {
    const warn = document.getElementById('slot-duration-warning');
    const mismatch = slotDurationMismatch();
    if (!mismatch || durationOverride) { warn.style.display = 'none'; return; }
    document.getElementById('slot-duration-warning-text').textContent =
      '⚠️ Deze tijden geven een duur van ' + mismatch.mins + ' minuten, maar ' +
      mismatch.type.name + ' hoort ' + mismatch.type.duration_min + ' minuten te duren.';
    warn.style.display = 'block';
  }
  ['slot-session-type', 'slot-start', 'slot-end'].forEach(fieldId => {
    document.getElementById(fieldId).addEventListener('change', () => {
      durationOverride = false;
      updateDurationWarning();
    });
  });
  document.getElementById('slot-duration-dismiss').addEventListener('click', () => {
    durationOverride = true;
    document.getElementById('slot-duration-warning').style.display = 'none';
    document.getElementById('slot-error').textContent = '';
  });

  function openSlotModal(slot) {
    document.getElementById('slot-modal-title').textContent = slot ? 'Slot bewerken' : 'Slot toevoegen';
    document.getElementById('slot-id').value       = slot ? slot.id : '';
    document.getElementById('slot-date').value     = slot ? slot.date : '';
    document.getElementById('slot-start').value    = slot ? slot.start_time : '';
    document.getElementById('slot-end').value      = slot ? slot.end_time : '';
    document.getElementById('slot-capacity').value = slot && slot.max_capacity ? slot.max_capacity : '';
    document.getElementById('slot-notes').value    = slot ? (slot.notes || '') : '';
    document.getElementById('slot-artist').value   = slot ? (slot.artist || '') : '';
    document.getElementById('slot-edition').value  = slot ? (slot.edition || '') : '';
    const isPrivate = !!(slot && slot.is_private);
    // slot_price_cents = de eigen prijs van het slot (null = standaard van het type)
    document.getElementById('slot-price').value =
      slot && !isPrivate && slot.slot_price_cents != null && slot.slot_price_cents > 0 ? (slot.slot_price_cents / 100) : '';
    document.getElementById('slot-free').checked   = !!(slot && slot.price_cents === 0 && !isPrivate);
    const privBox = document.getElementById('slot-private');
    privBox.checked = isPrivate;
    document.getElementById('slot-private-persons').value =
      isPrivate && slot.max_capacity ? slot.max_capacity : '';
    document.getElementById('slot-private-price').value =
      isPrivate && slot.price_cents != null ? (slot.price_cents / 100) : '';
    privBox.onchange.call(privBox);
    if (slot) document.getElementById('slot-session-type').value = slot.session_type_id;
    document.getElementById('slot-error').textContent = '';
    durationOverride = false;
    updateSlotSpecialUI();
    updateDurationWarning();
    document.getElementById('slot-modal').classList.add('open');
  }

  function closeSlotModal() {
    document.getElementById('slot-modal').classList.remove('open');
  }

  document.getElementById('slot-form').addEventListener('submit', async e => {
    e.preventDefault();
    const id        = document.getElementById('slot-id').value;
    const isPrivate = document.getElementById('slot-private').checked;
    const privatePersons = parseInt(document.getElementById('slot-private-persons').value, 10);
    const privatePrice   = parseFloat(document.getElementById('slot-private-price').value);
    const priceRaw       = document.getElementById('slot-price').value.trim();
    const customPrice    = priceRaw === '' ? null : Math.round(parseFloat(priceRaw) * 100);
    const slotType       = sessionTypes.find(t => t.id === +document.getElementById('slot-session-type').value);
    const body = {
      session_type_id: +document.getElementById('slot-session-type').value,
      date:       document.getElementById('slot-date').value,
      start_time: document.getElementById('slot-start').value,
      end_time:   document.getElementById('slot-end').value,
      max_capacity: isPrivate
        ? (isNaN(privatePersons) ? null : privatePersons)
        : (document.getElementById('slot-capacity').value || null),
      notes:      document.getElementById('slot-notes').value || null,
      artist:     document.getElementById('slot-artist').value.trim() || null,
      edition:    document.getElementById('slot-edition').value.trim() || null,
      is_private: isPrivate,
      price_cents: isPrivate
        ? (isNaN(privatePrice) ? null : Math.round(privatePrice * 100))
        : (document.getElementById('slot-free').checked ? 0 : (customPrice !== null && !isNaN(customPrice) ? customPrice : null)),
    };

    if (isPrivate && (!body.price_cents || body.price_cents <= 0 || !body.max_capacity)) {
      document.getElementById('slot-error').textContent =
        'Privéverhuur: vul zowel het aantal personen als de totaalprijs (meer dan €0) in.';
      return;
    }
    if (!isPrivate && isSpecialType(slotType)) {
      if (!body.edition) {
        document.getElementById('slot-error').textContent = 'Geef de special een naam (bijv. "Aufguss mini masterclass").';
        return;
      }
      if (body.price_cents === null) {
        document.getElementById('slot-error').textContent = 'Vul een prijs per persoon in voor de special (of vink "Gratis sessie" aan).';
        return;
      }
    }

    if (slotDurationMismatch() && !durationOverride) {
      updateDurationWarning();
      document.getElementById('slot-error').textContent =
        'De duur wijkt af van de standaard. Pas de tijden aan, of bevestig hierboven dat het een uitzondering is.';
      return;
    }

    const btn = document.getElementById('slot-modal-submit');
    btn.disabled = true;
    try {
      const save = payload => id
        ? api('/slots/' + id, { method: 'PUT', body: JSON.stringify(payload) })
        : api('/slots', { method: 'POST', body: JSON.stringify(payload) });

      let res = await save(body);
      // Overlap met een bestaand slot: bewust doorzetten kan (bijv. een
      // publiek slot naast een privéboeking op dezelfde tijd openzetten)
      if (res && res.code === 'OVERLAP') {
        if (confirm(res.error + '\n\nWeet je zeker dat je dit slot tóch wilt ' + (id ? 'opslaan' : 'aanmaken') + '? Beide slots verkopen dan tegelijk plekken voor dezelfde sauna.')) {
          res = await save({ ...body, allow_overlap: true });
        } else {
          btn.disabled = false;
          return;
        }
      }
      if (res && res.error) {
        document.getElementById('slot-error').textContent = res.error;
      } else {
        closeSlotModal();
        loadSlots();
      }
    } catch (err) {
      document.getElementById('slot-error').textContent = 'Fout bij opslaan.';
    }
    btn.disabled = false;
  });

  window.editSlot = async function (id) {
    const slots = await api('/slots?from=2000-01-01');
    const slot  = slots.find(s => s.id === id);
    if (slot) openSlotModal(slot);
  };

  window.copySlotLink = function (id, btn) {
    const link = location.origin + '/booking?slot=' + id;
    navigator.clipboard.writeText(link).then(() => {
      const orig = btn.textContent;
      btn.textContent = 'Gekopieerd!';
      setTimeout(() => { btn.textContent = orig; }, 2000);
    }).catch(() => {
      prompt('Kopieer de link handmatig:', link);
    });
  };

  // Online boeken voor publiek dicht/open (slot blijft zichtbaar als "gesloten")
  window.toggleSlotBooking = async function (id, closed) {
    try {
      await apiOk('/slots/' + id + '/booking-closed', { method: 'PATCH', body: JSON.stringify({ closed }) });
    } catch (e) {
      alert(e.message || tr('Opslaan mislukt.', 'Saving failed.'));
      return;
    }
    loadSlots();
  };

  window.cancelSlot = function (id) {
    showConfirm(
      'Slot annuleren',
      'Weet je zeker dat je slot #' + id + ' wilt annuleren? Alle bijbehorende boekingen worden geannuleerd, betaalde boekingen worden automatisch terugbetaald en alle klanten krijgen een annuleringsmail.',
      async () => {
        const result = await api('/slots/' + id, { method: 'DELETE' });
        if (result && (result.cancelled_bookings > 0 || (result.failed_refunds || []).length)) {
          let msg = `Slot geannuleerd. ${result.cancelled_bookings} boeking(en) geannuleerd, ${result.refunds} terugbetaling(en) gestart. Alle klanten hebben een mail ontvangen.`;
          const failed = result.failed_refunds || [];
          if (failed.length) {
            msg += `\n\n⚠️ LET OP: ${failed.length} terugbetaling(en) MISLUKT - handmatig regelen via het Stripe-dashboard:\n` +
              failed.map(f => `- ${f.customer || '?'} (${f.email || '?'}): ${formatEur(f.cents || 0)}${f.booking_id ? ' (boeking #' + f.booking_id + ')' : ''}${f.waitlist_id ? ' (wachtlijst #' + f.waitlist_id + ')' : ''}`).join('\n');
          }
          alert(msg);
        }
        loadSlots();
      }
    );
  };

  // Datum in NL-tijdzone (toISOString geeft UTC: tussen 00:00–02:00 NL de vorige dag)
  function nlDateStr(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' });
  }

  // ─── Schedule ─────────────────────────────────────────────────────────────
  (function initSchedule() {
    const input = document.getElementById('schedule-date');
    input.value = nlDateStr();

    document.getElementById('schedule-prev').addEventListener('click', () => {
      const d = new Date(input.value + 'T12:00:00');
      d.setDate(d.getDate() - 1);
      input.value = d.toISOString().slice(0, 10);
      loadSchedule();
    });
    document.getElementById('schedule-today').addEventListener('click', () => {
      input.value = nlDateStr();
      loadSchedule();
    });
    // Zoeken op naam/e-mail binnen de dag (alleen tonen/verbergen, geen request)
    document.getElementById('schedule-search').addEventListener('input', applyScheduleSearch);
    // Automatisch verversen (elke minuut) zodat nieuwe boekingen verschijnen,
    // behalve als iemand op het scherm aan het typen is
    let scheduleDirty = false;
    document.getElementById('schedule-slots').addEventListener('input', () => { scheduleDirty = true; });
    document.getElementById('schedule-note').addEventListener('input', () => { scheduleDirty = true; });
    window.markScheduleClean = () => { scheduleDirty = false; };
    setInterval(() => {
      const view = document.getElementById('view-schedule');
      if (!adminToken || !view.classList.contains('active') || document.hidden || scheduleDirty) return;
      const active = document.activeElement;
      if (active && view.contains(active) && /INPUT|TEXTAREA/.test(active.tagName) && active.id !== 'schedule-search') return;
      loadSchedule({ silent: true });
    }, 60000);
    document.getElementById('schedule-next').addEventListener('click', () => {
      const d = new Date(input.value + 'T12:00:00');
      d.setDate(d.getDate() + 1);
      input.value = d.toISOString().slice(0, 10);
      loadSchedule();
    });
    input.addEventListener('change', loadSchedule);
  })();

  let scheduleUsers = {};
  let scheduleCheckins = {};   // bookingId -> { size, checked } voor de ingecheckt-teller
  let scheduleReq = 0;         // alleen het laatst opgevraagde rooster renderen
  let notesContext  = 'customers';

  // Dagnotitie: admin kan schrijven, personeel met rooster-toegang leest mee
  function renderScheduleNote(date, noteRow) {
    const el = document.getElementById('schedule-note');
    if (!el) return;
    const note = (noteRow && noteRow.note) || '';

    if (isAdminUser) {
      el.innerHTML = `
        <div style="background:#fff;border:1px solid var(--border);border-radius:12px;padding:14px 16px;margin:0 0 16px;">
          <div style="font-weight:700;color:var(--brown);margin-bottom:8px;">${tr('📌 Dagnotitie voor het team', '📌 Day note for the team')}</div>
          <textarea id="schedule-note-text" rows="2" maxlength="2000" placeholder="${tr("Zichtbaar voor al het personeel op deze roosterdag - bijv. 'IJsbad 2 is in onderhoud' of 'Groep van 8 om 16:00, graag extra handdoeken klaarleggen'", "Visible to all staff on this day - e.g. 'Ice bath 2 is under maintenance' or 'Group of 8 at 16:00, please prepare extra towels'")}" style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid var(--border);border-radius:8px;font:inherit;font-size:14px;resize:vertical;">${escapeHtml(note)}</textarea>
          <div style="display:flex;gap:10px;align-items:center;margin-top:8px;">
            <button class="btn btn--primary btn--sm" id="schedule-note-save">${tr('Opslaan', 'Save')}</button>
            <span id="schedule-note-status" style="font-size:13px;color:var(--muted);"></span>
          </div>
        </div>`;
      document.getElementById('schedule-note-save').addEventListener('click', async () => {
        const text   = document.getElementById('schedule-note-text').value;
        const status = document.getElementById('schedule-note-status');
        status.textContent = tr('Opslaan…', 'Saving…');
        try {
          await apiOk('/schedule-note', { method: 'PUT', body: JSON.stringify({ date, note: text }) });
          status.textContent = text.trim() ? tr('Opgeslagen ✓', 'Saved ✓') : tr('Notitie verwijderd ✓', 'Note removed ✓');
          if (window.markScheduleClean) window.markScheduleClean();
        } catch {
          status.textContent = tr('Opslaan mislukt - probeer het opnieuw', 'Saving failed - please try again');
        }
      });
    } else {
      // Personeel: alleen tonen als er een notitie is
      el.innerHTML = note ? `
        <div style="background:#FFF4E3;border:1px solid #F2C299;border-radius:12px;padding:14px 16px;margin:0 0 16px;">
          <div style="font-weight:700;color:var(--brown);margin-bottom:4px;">${tr('📌 Dagnotitie', '📌 Day note')}</div>
          <div style="font-size:14px;color:var(--brown);white-space:pre-wrap;">${escapeHtml(note)}</div>
        </div>` : '';
    }
  }

  // Label achter de naam in het rooster: waarmee is er geboekt, en is de gast lid
  function payBadge(b) {
    const pill = (bg, fg, text, title) => ` <span title="${escapeHtml(title || '')}" style="display:inline-flex;align-items:center;background:${bg};color:${fg};border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:4px;vertical-align:middle;">${escapeHtml(text)}</span>`;
    // Crew (vrijwilliger) altijd tonen; bij een gratis crewboeking geen extra label
    const crew = b.is_volunteer ? pill('#2E2A26', '#F2C299', 'Crew', tr('Vrijwilliger', 'Volunteer')) : '';
    if (b.pay_source === 'volunteer') return crew;
    return crew + payLabel();
    function payLabel() {
    if (b.pay_source === 'membership')
      return pill('#E3F2FD', '#1565C0', tr('Abonnement', 'Membership'), b.member_plan || '');
    if (b.pay_source === 'punch')
      return pill('#FFF3E0', '#B26A00', tr('Strippenkaart', 'Punch pass'));
    if (b.pay_source === 'free_credits')
      return pill('#F3E5F5', '#6A1B9A', tr('Gratis credits', 'Free credits'));
    // Lid, maar deze boeking los betaald (bijv. extra personen of een Special)
    if (b.member_plan)
      return pill('#fff', '#1565C0', tr('Lid', 'Member'), b.member_plan).replace('background:#fff', 'background:#fff;border:1px solid #90CAF9');
    return '';
    }
  }

  function applyScheduleSearch() {
    const q = (document.getElementById('schedule-search').value || '').trim().toLowerCase();
    document.querySelectorAll('#schedule-slots .slot-card').forEach(card => {
      let any = false;
      card.querySelectorAll('.checkin-row').forEach(row => {
        const hit = !q || row.querySelector('.checkin-row__info').textContent.toLowerCase().includes(q);
        row.style.display = hit ? '' : 'none';
        if (hit) any = true;
      });
      card.style.display = !q || any ? '' : 'none';
    });
  }

  // silent: verversen op de achtergrond zonder "Laden…", zonder de dagnotitie
  // te overschrijven en op dezelfde scrollpositie
  async function loadSchedule(opts = {}) {
    const silent = opts.silent === true;
    const date = document.getElementById('schedule-date').value;
    const slotsEl   = document.getElementById('schedule-slots');
    const summaryEl = document.getElementById('schedule-summary');
    const scrollY = window.scrollY;
    if (!silent) {
      slotsEl.innerHTML = `<div class="loading">${tr('Laden…', 'Loading…')}</div>`;
      summaryEl.innerHTML = '';
      if (window.markScheduleClean) window.markScheduleClean();
    }
    const reqId = ++scheduleReq;

    let rows, noteRow;
    try {
      [rows, noteRow] = await Promise.all([
        api('/schedule?date=' + date),
        api('/schedule-note?date=' + date).catch(() => null),
      ]);
    } catch {
      if (reqId === scheduleReq && !silent) slotsEl.innerHTML = `<p style="color:#C62828">${tr('Fout bij laden.', 'Loading failed.')}</p>`;
      return;
    }
    // Snel doorgeklikt: een trager antwoord van een eerdere dag negeren
    if (reqId !== scheduleReq) return;
    if (!Array.isArray(rows)) {
      if (!silent) slotsEl.innerHTML = '<p style="color:#C62828">' + escapeHtml((rows && rows.error) || tr('Fout bij laden.', 'Loading failed.')) + '</p>';
      return;
    }

    // Dagnotitie altijd tonen - ook op dagen zonder sessies
    if (!silent) renderScheduleNote(date, noteRow);

    // Group rows by slot_id
    const slotMap = new Map();
    rows.forEach(r => {
      if (!slotMap.has(r.slot_id)) {
        slotMap.set(r.slot_id, {
          slot_id:      r.slot_id,
          session_name: r.session_name,
          edition:      r.edition || null,
          booking_closed: !!r.booking_closed,
          color:        r.color,
          start_time:   r.start_time,
          end_time:     r.end_time,
          capacity:     r.capacity,
          is_aufguss:   /aufguss|opgieting/i.test(r.session_name || ''),
          aufguss_variant: r.aufguss_variant || '',
          bookings: [],
        });
      }
      if (r.booking_id) {
        slotMap.get(r.slot_id).bookings.push({
          id:            r.booking_id,
          user_id:       r.user_id,
          customer_name: r.customer_name,
          customer_email:r.customer_email,
          // Hele sessie privé: echte groepsgrootte tonen (de boeking claimt alle plekken)
          group_size:    r.is_buyout && r.party_size ? r.party_size : r.group_size,
          is_buyout:     !!r.is_buyout,
          checked_in:    r.checked_in,
          admin_notes:   r.admin_notes || '',
          private_notes: r.admin_notes_private || '',
          past_visits:   r.past_visits || 0,
          aufguss_history: r.aufguss_history || null,
          is_community:  !!r.is_community_rate,
          pay_source:    r.pay_source || null,
          is_volunteer:  !!r.is_volunteer,
          member_plan:   r.member_plan || null,
        });
      }
    });

    // Slots met boeken dicht niet in het rooster, tenzij er al gasten geboekt staan
    const slots = [...slotMap.values()].filter(sl => !sl.booking_closed || sl.bookings.length);

    scheduleUsers = {};
    scheduleCheckins = {};
    slots.forEach(sl => sl.bookings.forEach(b => {
      scheduleCheckins[b.id] = { size: Number(b.group_size) || 1, checked: !!b.checked_in };
      if (b.user_id) scheduleUsers[b.user_id] = { name: b.customer_name, notes: b.admin_notes, private_notes: b.private_notes };
    }));

    if (!slots.length) {
      slotsEl.innerHTML = `<p style="color:var(--muted);text-align:center;padding:40px 0">${tr('Geen sessies gepland op deze dag.', 'No sessions scheduled on this day.')}</p>`;
      return;
    }

    // Summary pills
    const totalPeople  = slots.reduce((s, sl) => s + sl.bookings.reduce((a, b) => a + b.group_size, 0), 0);
    const checkedIn    = slots.reduce((s, sl) => s + sl.bookings.filter(b => b.checked_in).reduce((a, b) => a + b.group_size, 0), 0);
    const totalSlots   = slots.length;
    const [wd, dm]     = new Date(date + 'T12:00:00').toLocaleDateString(uiLocale(), { weekday: 'long', day: 'numeric', month: 'long' }).replace(',', '').split(' ').reduce((a, w, i) => { if (i === 0) a[0] = w; else a[1] = (a[1] ? a[1] + ' ' : '') + w; return a; }, ['','']);
    summaryEl.innerHTML = [
      `<div class="schedule-pill"><strong>${wd}</strong> ${dm}</div>`,
      `<div class="schedule-pill"><strong>${totalSlots}</strong> ${tr('sessie', 'session')}${totalSlots !== 1 ? 's' : ''}</div>`,
      `<div class="schedule-pill"><strong>${totalPeople}</strong> ${tr('verwacht', 'expected')}</div>`,
      `<div class="schedule-pill"><strong id="schedule-checkedin-count">${checkedIn}</strong> ${tr('ingecheckt', 'checked in')}</div>`,
    ].join('');

    slotsEl.innerHTML = slots.map(sl => {
      const booked   = sl.bookings.reduce((s, b) => s + b.group_size, 0);
      const pct      = sl.capacity ? Math.min(100, booked / sl.capacity * 100) : 0;
      const isFull   = sl.capacity && booked >= sl.capacity;

      const bookingRows = sl.bookings.length
        ? sl.bookings.map(b => `
            <div class="checkin-row ${b.checked_in ? 'checkin-row--in' : ''}" id="checkin-row-${b.id}">
              <div class="checkin-row__info" ${b.user_id ? `style="cursor:pointer" title="${tr('Klik om notities te bewerken', 'Click to edit notes')}" onclick="openScheduleNotes(${b.user_id})"` : ''}>
                <div class="checkin-row__name">${escapeHtml(b.customer_name)}${b.is_buyout ? ` <span title="${tr('Hele sessie privé uitgekocht', 'Entire session bought out')}" style="display:inline-flex;align-items:center;background:#EDE7F6;color:#4527A0;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:4px;vertical-align:middle;">🔒 ${tr('Privé sessie', 'Private session')}</span>` : ''}${payBadge(b)}${b.is_community ? ' <span style="display:inline-flex;align-items:center;background:#E8F5E9;color:#2E7D32;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:4px;vertical-align:middle;">Community</span>' : ''}</div>
                <div class="checkin-row__meta">${escapeHtml(b.customer_email)} · ${b.group_size} ${b.group_size === 1 ? tr('persoon', 'person') : tr('personen', 'people')} · ${b.past_visits === 0 ? tr('🌱 eerste bezoek', '🌱 first visit') : b.past_visits + tr('× eerder geweest', '× visited before')}</div>
                ${sl.is_aufguss ? aufgussHistoryLine(b) : ''}
                ${b.admin_notes ? `<div class="checkin-row__notes">📝 ${escapeHtml(b.admin_notes)}</div>` : ''}
                ${b.private_notes ? `<div class="checkin-row__notes">🔒 ${escapeHtml(b.private_notes)}</div>` : ''}
              </div>
              <button class="checkin-btn ${b.checked_in ? 'checkin-btn--in' : ''}"
                      onclick="toggleCheckin(${b.id}, ${!b.checked_in})">
                ${b.checked_in ? tr('✓ Ingecheckt', '✓ Checked in') : 'Check in'}
              </button>
            </div>
          `).join('')
        : `<div class="slot-empty">${tr('Geen boekingen', 'No bookings')}</div>`;

      return `
        <div class="slot-card">
          <div class="slot-card__header">
            <div class="slot-card__title">
              <div class="slot-color-dot" style="background:${sl.color}"></div>
              <div>
                <div class="slot-card__name">${escapeHtml(sl.session_name)}${sl.edition ? ` <span style="font-weight:600;color:#B23A0F;font-size:12px;">✨ ${escapeHtml(sl.edition)}</span>` : ''}</div>
                <div class="slot-card__time">${sl.start_time} – ${sl.end_time}</div>
              </div>
            </div>
            <div class="slot-capacity-bar">
              <div class="capacity-track">
                <div class="capacity-fill ${isFull ? 'capacity-fill--full' : ''}" style="width:${pct}%"></div>
              </div>
              <span>${booked}${sl.capacity ? ' / ' + sl.capacity : ''} ${tr('mensen', 'people')}</span>
            </div>
          </div>
          <div class="slot-card__body">${aufgussEditor(sl)}${bookingRows}</div>
        </div>
      `;
    }).join('');
    applyScheduleSearch();
    if (silent) window.scrollTo(0, scrollY);
  }

  // Aufguss-logboek (intern): welke opgieting is er gepland/gedaan, en wat
  // kregen terugkerende gasten de laatste keren - zodat Luke geen variant
  // dubbel geeft.
  function fmtShortDate(d) {
    var str = String(d).slice(0, 10);
    return str.slice(8, 10) + '-' + str.slice(5, 7);
  }

  function aufgussHistoryLine(b) {
    if (!b.aufguss_history || !b.aufguss_history.length)
      return `<div class="checkin-row__notes" style="color:var(--muted)">\uD83D\uDCA8 ${tr('Nog geen eerdere opgieting gelogd', 'No previous Aufguss logged yet')}</div>`;
    const items = b.aufguss_history.map(h => `<strong>${escapeHtml(h.variant)}</strong> (${fmtShortDate(h.date)})`).join(' \u00B7 ');
    return `<div class="checkin-row__notes">\uD83D\uDCA8 ${tr('Eerdere opgietingen', 'Previous Aufguss')}: ${items}</div>`;
  }

  function aufgussEditor(sl) {
    if (!sl.is_aufguss) return '';
    return `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid var(--border);margin-bottom:8px;">
        <span style="font-size:13px;font-weight:700;">\uD83D\uDCA8 ${tr('Opgieting', 'Aufguss')}:</span>
        <input type="text" id="aufguss-variant-${sl.slot_id}" value="${escapeHtml(sl.aufguss_variant)}" placeholder="${tr('bijv. #3', 'e.g. #3')}" maxlength="100" style="width:130px;padding:6px 10px;border:1px solid var(--border);border-radius:8px;font:inherit;font-size:13px;">
        <button class="btn btn--outline btn--sm" style="padding:6px 14px;font-size:12px;" onclick="saveAufgussVariant(${sl.slot_id})">${tr('Opslaan', 'Save')}</button>
        <span id="aufguss-variant-msg-${sl.slot_id}" style="font-size:12px;color:var(--muted);"></span>
      </div>`;
  }

  window.saveAufgussVariant = async function (slotId) {
    const input = document.getElementById('aufguss-variant-' + slotId);
    const msg   = document.getElementById('aufguss-variant-msg-' + slotId);
    msg.textContent = tr('Opslaan\u2026', 'Saving\u2026');
    try {
      const res = await api('/aufguss-variant', { method: 'PUT', body: JSON.stringify({ slot_id: slotId, variant: input.value }) });
      if (res && res.error) { msg.textContent = res.error; return; }
      msg.textContent = input.value.trim() ? tr('Opgeslagen \u2713', 'Saved \u2713') : tr('Verwijderd \u2713', 'Removed \u2713');
      if (window.markScheduleClean) window.markScheduleClean();
    } catch (e) {
      msg.textContent = tr('Opslaan mislukt', 'Saving failed');
    }
  };

  window.toggleCheckin = async function (bookingId, checkedIn) {
    const row = document.getElementById('checkin-row-' + bookingId);
    const btnEl = row && row.querySelector('.checkin-btn');
    if (btnEl) btnEl.disabled = true;
    try {
      await apiOk('/bookings/' + bookingId + '/checkin', {
        method: 'PATCH',
        body: JSON.stringify({ checked_in: checkedIn }),
      });
    } catch (e) {
      alert(tr('Inchecken mislukt: ', 'Check-in failed: ') + (e.message || tr('onbekende fout', 'unknown error')));
      return;
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
    // Alleen deze rij en de teller bijwerken: een volledige reload sprong
    // naar boven en wiste niet-opgeslagen tekst (dagnotitie, Aufguss-veld)
    if (row) {
      row.classList.toggle('checkin-row--in', checkedIn);
      const btn = row.querySelector('.checkin-btn');
      btn.classList.toggle('checkin-btn--in', checkedIn);
      btn.textContent = checkedIn ? tr('✓ Ingecheckt', '✓ Checked in') : 'Check in';
      btn.setAttribute('onclick', `toggleCheckin(${bookingId}, ${!checkedIn})`);
    }
    const entry = scheduleCheckins[bookingId];
    if (entry) {
      entry.checked = checkedIn;
      const pill = document.getElementById('schedule-checkedin-count');
      if (pill) pill.textContent = Object.values(scheduleCheckins).filter(x => x.checked).reduce((a, x) => a + x.size, 0);
    }
  };

  // ─── Customers ────────────────────────────────────────────────────────────
  let allCustomers = [];

  async function loadCustomers() {
    const tbody = document.getElementById('customers-table-body');
    try {
      allCustomers = await api('/customers');
    } catch {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#C62828;padding:24px">Fout bij laden van klanten.</td></tr>';
      return;
    }
    if (!Array.isArray(allCustomers)) allCustomers = [];
    applyCustomerSearch();
    loadVisitBuckets();
  }

  // ─── Aantal keer geweest + export per aantal ──────────────────────────────
  async function loadVisitBuckets() {
    const el = document.getElementById('visits-buckets');
    let buckets;
    try {
      buckets = await api('/customers/visits');
    } catch {
      buckets = null;
    }
    if (!Array.isArray(buckets)) { el.innerHTML = '<span style="color:#C62828;font-size:13px">Fout bij laden.</span>'; return; }
    if (!buckets.length) { el.innerHTML = '<span style="color:var(--muted);font-size:13px">Nog geen klanten.</span>'; return; }
    el.innerHTML = buckets.map(b => `
      <button type="button" class="btn btn--outline btn--sm" data-visits="${b.visits}" title="Exporteer de ${b.customers} klant(en) die ${b.visits}× zijn geweest">
        ${b.visits === 0 ? 'Nog niet geweest' : b.visits + '× geweest'} · <strong>${b.customers}</strong>
      </button>`).join('');
  }

  async function downloadVisitsCsv(visits) {
    try {
      const qs = visits === null ? '' : '?visits=' + visits;
      const res = await fetch('/api/admin/customers/visits/export.csv' + qs, {
        headers: { 'Authorization': 'Bearer ' + adminToken },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = visits === null ? 'klanten-aantal-bezoeken.csv' : 'klanten-' + visits + 'x-geweest.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      alert('CSV-export mislukt: ' + err.message);
    }
  }

  document.getElementById('visits-buckets').addEventListener('click', e => {
    const btn = e.target.closest('[data-visits]');
    if (btn) downloadVisitsCsv(parseInt(btn.dataset.visits, 10));
  });
  document.getElementById('visits-export-all').addEventListener('click', e => {
    e.preventDefault();
    downloadVisitsCsv(null);
  });

  function applyCustomerSearch() {
    const q = (document.getElementById('customer-search').value || '').trim().toLowerCase();
    renderCustomers(!q ? allCustomers : allCustomers.filter(c =>
      (c.name || '').toLowerCase().includes(q) || (c.email || '').toLowerCase().includes(q)
    ));
  }
  document.getElementById('customer-search').addEventListener('input', applyCustomerSearch);

  // Export via fetch met Authorization-header (token hoort niet in de URL)
  document.getElementById('customers-export-btn').addEventListener('click', async (e) => {
    e.preventDefault();
    try {
      const res = await fetch('/api/admin/customers/export.csv', {
        headers: { 'Authorization': 'Bearer ' + adminToken },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'klanten.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      alert('CSV-export mislukt: ' + err.message);
    }
  });

  function renderCustomers(list) {
    const tbody = document.getElementById('customers-table-body');
    if (!list.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:24px">Geen klanten gevonden.</td></tr>';
      return;
    }

    tbody.innerHTML = list.map(c => `
      <tr style="cursor:pointer" onclick="openCustomerDetail(${c.id})">
        <td>${c.id}</td>
        <td style="font-weight:600">${escapeHtml(c.name)}</td>
        <td>${escapeHtml(c.email)}</td>
        <td>${formatDate(c.created_at ? nlDate(new Date(c.created_at)) : '')}</td>
        <td>${c.booking_count}</td>
        <td style="max-width:180px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--muted);font-size:13px">
          ${[c.admin_notes ? escapeHtml(c.admin_notes) : '', c.admin_notes_private ? '🔒 ' + escapeHtml(c.admin_notes_private) : ''].filter(Boolean).join(' · ') || '<em style="opacity:.4">–</em>'}
        </td>
        <td>
          <button class="btn btn--outline btn--sm" onclick="event.stopPropagation();openNotesModal(${c.id})">Notities</button>
        </td>
      </tr>
    `).join('');
  }

  // ─── Customer detail modal ─────────────────────────────────────────────────
  window.openCustomerDetail = async function (id) {
    const c = allCustomers.find(x => x.id === id);
    if (!c) return;

    document.getElementById('customer-modal-name').textContent = c.name;
    const waiverBadge = c.waiver_signed_at
      ? `<span style="background:#E8F5E9;color:#2E7D32;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:8px;">✓ Waiver</span>`
      : `<span style="background:#FFF3E0;color:#E65100;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:8px;">⚠ Geen waiver</span>`;
    const crewBadge = c.is_volunteer
      ? `<span style="background:#2E2A26;color:#F2C299;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:8px;">Crew</span>`
      : '';
    const discountBadge = Number(c.discount_pct) > 0
      ? `<span style="background:#E3F2FD;color:#1565C0;border-radius:100px;padding:2px 8px;font-size:11px;font-weight:700;margin-left:8px;">${c.discount_pct}% korting</span>`
      : '';
    document.getElementById('customer-modal-meta').innerHTML = escapeHtml(c.email) + ' · Geregistreerd ' + formatDate(c.created_at ? nlDate(new Date(c.created_at)) : '') + waiverBadge + discountBadge + crewBadge;
    document.getElementById('customer-modal-bookings').innerHTML = '<div class="loading">Laden…</div>';
    document.getElementById('customer-modal').classList.add('open');

    // Credits, korting en AVG-verwijderen zijn alleen voor de admin (backend: requireAdmin)
    ['customer-modal-delete', 'customer-modal-discount-btn', 'customer-modal-volunteer-btn', 'customer-modal-credits-btn'].forEach(btnId => {
      const b = document.getElementById(btnId);
      if (b) b.style.display = isAdminUser ? '' : 'none';
    });

    // Wire GDPR delete button
    document.getElementById('customer-modal-delete').onclick = async function () {
      if (!confirm('GDPR: verwijder alle persoonsgegevens van ' + c.name + '? Boekingsgeschiedenis blijft bewaard voor financiële administratie.')) return;
      try {
        await apiOk('/customers/' + c.id, { method: 'DELETE' });
        document.getElementById('customer-modal').classList.remove('open');
        loadCustomers();
      } catch (e) { alert('Verwijderen mislukt: ' + (e.message || 'onbekende fout')); }
    };

    // Wire discount toggle (medehuurders: 20% op losse sessies, alleen eigen plek)
    const discountBtn = document.getElementById('customer-modal-discount-btn');
    discountBtn.textContent = Number(c.discount_pct) > 0 ? `Korting uitzetten (${c.discount_pct}%)` : '20% korting aanzetten';
    discountBtn.onclick = async function () {
      const newPct = Number(c.discount_pct) > 0 ? 0 : 20;
      const msg = newPct > 0
        ? '20% medehuurderskorting aanzetten voor ' + c.name + '?\n\nGeldt alleen voor losse sessies en alleen voor de eigen plek (niet voor extra personen in de groep). Blijft actief tot je hem uitzet.'
        : 'Korting uitzetten voor ' + c.name + '?';
      if (!confirm(msg)) return;
      try {
        await apiOk('/customers/' + c.id + '/discount', {
          method: 'PATCH',
          body: JSON.stringify({ pct: newPct }),
        });
        c.discount_pct = newPct;
        openCustomerDetail(id);
      } catch (e) {
        alert('Korting wijzigen mislukt: ' + (e.message || 'onbekende fout'));
      }
    };

    // Vrijwilliger (crew): eigen plek bij reguliere saunasessies gratis
    const volunteerBtn = document.getElementById('customer-modal-volunteer-btn');
    volunteerBtn.textContent = c.is_volunteer ? 'Crew uitzetten' : 'Crew (gratis boeken) aanzetten';
    volunteerBtn.onclick = async function () {
      const on = !c.is_volunteer;
      const msg = on
        ? c.name + ' als crew (vrijwilliger) markeren?\n\nKan dan gratis boeken: alleen de eigen plek, alleen reguliere saunasessies. Extra personen en het Kantine-diner betaalt diegene gewoon. In het rooster staat het label Crew.'
        : 'Crew uitzetten voor ' + c.name + '? Boekingen die al gemaakt zijn blijven staan.';
      if (!confirm(msg)) return;
      try {
        await apiOk('/customers/' + c.id + '/volunteer', { method: 'PATCH', body: JSON.stringify({ on }) });
        c.is_volunteer = on;
        openCustomerDetail(id);
      } catch (e) {
        alert('Crew wijzigen mislukt: ' + (e.message || 'onbekende fout'));
      }
    };

    // Wire free-credits button (giveaways etc. - creates a €0 punch pass)
    document.getElementById('customer-modal-credits-btn').onclick = async function () {
      const input = prompt('Hoeveel gratis credits wil je ' + c.name + ' geven?\n\nEveryday/Extended = 1 credit, Ambient/Aufguss = 1,5 credits per persoon. Credits zijn 1 jaar geldig.');
      if (input === null) return;
      const credits = parseFloat(String(input).replace(',', '.'));
      if (!isFinite(credits) || credits <= 0 || credits > 100) {
        alert('Vul een geldig aantal credits in (tussen 0 en 100).');
        return;
      }
      if (!confirm(credits + ' gratis credit(s) geven aan ' + c.name + '?')) return;
      try {
        await apiOk('/customers/' + c.id + '/credits', {
          method: 'POST',
          body: JSON.stringify({ credits }),
        });
        alert(credits + ' credit(s) toegevoegd. ' + c.name + ' ziet ze direct in het account en kan ermee boeken.');
      } catch (e) {
        alert('Credits geven mislukt: ' + (e.message || 'onbekende fout'));
      }
    };

    // Wire notes button
    document.getElementById('customer-modal-notes-btn').onclick = function () {
      document.getElementById('customer-modal').classList.remove('open');
      openNotesModal(id);
    };

    let bookings;
    try {
      bookings = await api('/customers/' + id);
    } catch {
      document.getElementById('customer-modal-bookings').innerHTML = '<p style="color:#C62828;font-size:13px">Fout bij laden.</p>';
      return;
    }

    if (!bookings.length) {
      document.getElementById('customer-modal-bookings').innerHTML = '<p style="color:var(--muted);font-size:13px">Geen boekingen gevonden.</p>';
      return;
    }

    const statusMap = { confirmed: ['Bevestigd','confirmed'], pending: ['In behandeling','pending'], cancelled: ['Geannuleerd','cancelled'], unpaid: ['Niet afgerond','unpaid'] };

    document.getElementById('customer-modal-bookings').innerHTML = `
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead>
          <tr>
            <th style="text-align:left;padding:8px 10px;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em;border-bottom:1px solid var(--border)">Sessie</th>
            <th style="text-align:left;padding:8px 10px;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em;border-bottom:1px solid var(--border)">Datum</th>
            <th style="text-align:left;padding:8px 10px;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em;border-bottom:1px solid var(--border)">Tijd</th>
            <th style="text-align:left;padding:8px 10px;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em;border-bottom:1px solid var(--border)">Groep</th>
            <th style="text-align:left;padding:8px 10px;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em;border-bottom:1px solid var(--border)">Totaal</th>
            <th style="text-align:left;padding:8px 10px;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em;border-bottom:1px solid var(--border)">Status</th>
          </tr>
        </thead>
        <tbody>
          ${bookings.map(b => {
            const [label, cls] = statusMap[b.status === 'cancelled' && b.cancel_reason === 'unpaid' ? 'unpaid' : b.status] || ['–', 'pending'];
            return `<tr>
              <td style="padding:10px 10px;border-bottom:1px solid var(--border)">${escapeHtml(b.session_name)}</td>
              <td style="padding:10px 10px;border-bottom:1px solid var(--border)">${formatDate(b.date)}</td>
              <td style="padding:10px 10px;border-bottom:1px solid var(--border)">${b.start_time}–${b.end_time}</td>
              <td style="padding:10px 10px;border-bottom:1px solid var(--border)">${b.group_size}</td>
              <td style="padding:10px 10px;border-bottom:1px solid var(--border)">${formatBookingPayment(b)}</td>
              <td style="padding:10px 10px;border-bottom:1px solid var(--border)"><span class="status-badge status-badge--${cls}">${label}</span></td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    `;
  };

  document.getElementById('customer-modal-close').addEventListener('click', () => {
    document.getElementById('customer-modal').classList.remove('open');
  });

  // ─── Notes modal ──────────────────────────────────────────────────────────
  function fillNotesModal(id, name, notes, privateNotes) {
    document.getElementById('notes-modal-title').textContent = tr('Notities', 'Notes') + ' - ' + name;
    document.getElementById('notes-user-id').value  = id;
    document.getElementById('notes-textarea').value = notes || '';
    document.getElementById('notes-textarea-private').value = privateNotes || '';
    document.getElementById('notes-private-block').style.display = isAdminUser ? '' : 'none';
    document.getElementById('notes-error').textContent = '';
    document.getElementById('notes-modal').classList.add('open');
  }

  window.openNotesModal = function (id) {
    const c = allCustomers.find(x => x.id === id);
    if (!c) return;
    notesContext = 'customers';
    fillNotesModal(id, c.name, c.admin_notes, c.admin_notes_private);
  };

  // Vanuit het rooster: zelfde modal, maar na opslaan het rooster verversen
  window.openScheduleNotes = function (userId) {
    const u = scheduleUsers[userId];
    if (!u) return;
    notesContext = 'schedule';
    fillNotesModal(userId, u.name, u.notes, u.private_notes);
  };

  document.getElementById('notes-modal-cancel').addEventListener('click', () => {
    document.getElementById('notes-modal').classList.remove('open');
  });

  document.getElementById('notes-modal-save').addEventListener('click', async () => {
    const id    = document.getElementById('notes-user-id').value;
    const notes = document.getElementById('notes-textarea').value.trim() || null;
    const body  = { notes };
    if (isAdminUser) body.private_notes = document.getElementById('notes-textarea-private').value.trim() || null;
    const btn   = document.getElementById('notes-modal-save');
    btn.disabled = true;
    try {
      await apiOk('/customers/' + id + '/notes', {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      document.getElementById('notes-modal').classList.remove('open');
      if (notesContext === 'schedule') loadSchedule(); else loadCustomers();
    } catch (e) {
      document.getElementById('notes-error').textContent = tr('Fout bij opslaan', 'Saving failed') + (e && e.message ? ': ' + e.message : '.');
    }
    btn.disabled = false;
  });

  // ─── Confirm modal ────────────────────────────────────────────────────────
  let confirmCallback = null;
  document.getElementById('confirm-modal-cancel').addEventListener('click', () => {
    document.getElementById('confirm-modal').classList.remove('open');
    confirmCallback = null;
  });
  document.getElementById('confirm-modal-ok').addEventListener('click', () => {
    if (confirmCallback) confirmCallback();
    document.getElementById('confirm-modal').classList.remove('open');
    confirmCallback = null;
  });

  function showConfirm(title, body, cb) {
    document.getElementById('confirm-modal-title').textContent = title;
    document.getElementById('confirm-modal-body').textContent  = body;
    confirmCallback = cb;
    document.getElementById('confirm-modal').classList.add('open');
  }

  // ─── Schedule generator ───────────────────────────────────────────────────

  function loadGenerate() {
    const sel = document.getElementById('gen-session-type');
    sel.innerHTML = typeOptions();
    // Default date range: tomorrow → 8 weeks from now
    document.getElementById('gen-from').value = nlDateStr(1);
    document.getElementById('gen-to').value   = nlDateStr(56);
    document.getElementById('gen-preview').style.display = 'none';
    updateGenSpecialUI();
  }

  function buildSlotList() {
    const typeId    = parseInt(document.getElementById('gen-session-type').value);
    const startTime = document.getElementById('gen-start').value;
    const endTime   = document.getElementById('gen-end').value;
    const fromDate  = document.getElementById('gen-from').value;
    const toDate    = document.getElementById('gen-to').value;
    const capacity  = parseInt(document.getElementById('gen-capacity').value) || null;
    const days      = [...document.querySelectorAll('#gen-days input:checked')].map(i => parseInt(i.value));
    const isFree    = document.getElementById('gen-free').checked;
    const artist    = document.getElementById('gen-artist').value.trim() || null;
    const edition   = document.getElementById('gen-edition').value.trim() || null;
    const priceRaw  = document.getElementById('gen-price').value.trim();
    const customPrice = priceRaw === '' || isNaN(parseFloat(priceRaw)) ? null : Math.round(parseFloat(priceRaw) * 100);

    if (!typeId || !startTime || !endTime || !fromDate || !toDate || !days.length) return null;
    if (fromDate > toDate) return null;

    const slots = [];
    const cur = new Date(fromDate + 'T12:00:00');
    const end = new Date(toDate   + 'T12:00:00');
    while (cur <= end) {
      const dow = cur.getDay(); // 0=Sun…6=Sat
      if (days.includes(dow)) {
        slots.push({
          session_type_id: typeId,
          date:       cur.toISOString().slice(0, 10),
          start_time: startTime,
          end_time:   endTime,
          max_capacity: capacity,
          price_cents: isFree ? 0 : customPrice,
          artist: artist,
          edition: edition,
        });
      }
      cur.setDate(cur.getDate() + 1);
    }
    return slots;
  }

  const DAY_NL = ['Zo', 'Ma', 'Di', 'Wo', 'Do', 'Vr', 'Za'];

  // Zelfde duurcontrole als het losse slot-formulier, maar dan voor de generator
  let genDurationOverride = false;
  function updateGenSpecialUI() {
    const type = sessionTypes.find(t => t.id === +document.getElementById('gen-session-type').value);
    const special = isSpecialType(type);
    document.getElementById('gen-special-box').style.display = special ? 'block' : 'none';
    document.getElementById('gen-edition-label').textContent = special
      ? 'Naam van de special (verplicht)'
      : 'Speciale editie (optioneel - label op de site en in de mail)';
    document.getElementById('gen-edition').placeholder = special ? 'bijv. Aufguss mini masterclass' : 'bijv. Singles edition';
    document.getElementById('gen-price-label').textContent = special
      ? 'Prijs per persoon (€) - verplicht'
      : 'Prijs per persoon (€) - leeg = standaard van het type';
  }
  document.getElementById('gen-session-type').addEventListener('change', updateGenSpecialUI);

  function genDurationMismatch() {
    const type  = sessionTypes.find(t => t.id === +document.getElementById('gen-session-type').value);
    const start = document.getElementById('gen-start').value;
    const end   = document.getElementById('gen-end').value;
    if (!type || !type.duration_min || !start || !end || isSpecialType(type)) return null;
    const mins = (parseInt(end.slice(0, 2), 10) * 60 + parseInt(end.slice(3, 5), 10))
               - (parseInt(start.slice(0, 2), 10) * 60 + parseInt(start.slice(3, 5), 10));
    if (mins <= 0 || mins === type.duration_min) return null;
    return { mins, type };
  }
  function updateGenDurationWarning() {
    const warn = document.getElementById('gen-duration-warning');
    const mismatch = genDurationMismatch();
    if (!mismatch || genDurationOverride) { warn.style.display = 'none'; return; }
    document.getElementById('gen-duration-warning-text').textContent =
      '⚠️ Deze tijden geven een duur van ' + mismatch.mins + ' minuten, maar ' +
      mismatch.type.name + ' hoort ' + mismatch.type.duration_min + ' minuten te duren.';
    warn.style.display = 'block';
  }
  ['gen-session-type', 'gen-start', 'gen-end'].forEach(fieldId => {
    document.getElementById(fieldId).addEventListener('change', () => {
      genDurationOverride = false;
      updateGenDurationWarning();
    });
  });
  document.getElementById('gen-duration-dismiss').addEventListener('click', () => {
    genDurationOverride = true;
    document.getElementById('gen-duration-warning').style.display = 'none';
  });

  // Zelfde regel als de backend: custom types (bijv. massage) lopen naast de
  // sauna en botsen niet, in beide richtingen
  function findGenOverlap(s, existing) {
    const isCustomTypeId = id => !!(sessionTypes.find(t => t.id === +id) || {}).is_custom;
    if (isCustomTypeId(s.session_type_id)) return null;
    return existing.find(e =>
      !isCustomTypeId(e.session_type_id) &&
      String(e.date).slice(0, 10) === s.date &&
      !e.is_cancelled &&
      String(e.start_time).slice(0, 5) < s.end_time &&
      String(e.end_time).slice(0, 5) > s.start_time
    );
  }

  document.getElementById('gen-preview-btn').addEventListener('click', async () => {
    const slots = buildSlotList();
    const resultEl = document.getElementById('gen-result');
    resultEl.textContent = '';
    if (!slots) {
      alert('Vul alle velden in en selecteer minimaal één dag.');
      return;
    }
    if (!slots.length) {
      alert('Geen slots gevonden voor de geselecteerde periode en dagen.');
      return;
    }

    updateGenDurationWarning();

    // Special: naam en prijs zijn verplicht
    const genType = sessionTypes.find(t => t.id === +document.getElementById('gen-session-type').value);
    if (isSpecialType(genType)) {
      if (!document.getElementById('gen-edition').value.trim()) {
        alert('Geef de special een naam (bijv. "Aufguss mini masterclass").');
        return;
      }
      if (slots[0].price_cents === null) {
        alert('Vul een prijs per persoon in voor de special (of vink "Gratis sessies" aan).');
        return;
      }
    }

    // Bestaande slots in de periode ophalen om overlap te markeren
    let existing = [];
    try {
      existing = await api('/slots?from=' + document.getElementById('gen-from').value +
                           '&to=' + document.getElementById('gen-to').value);
      if (!Array.isArray(existing)) existing = [];
    } catch { existing = []; }

    let overlapCount = 0;
    const typeName = escapeHtml(document.getElementById('gen-session-type').selectedOptions[0].text);
    const freeBadge = document.getElementById('gen-free').checked
      ? ' <span style="background:#2E7D32;color:#fff;font-size:10px;padding:1px 6px;border-radius:100px;margin-left:6px;">GRATIS</span>'
      : '';
    document.getElementById('gen-preview-body').innerHTML = slots.map(s => {
      const d = new Date(s.date + 'T12:00:00');
      const overlap = findGenOverlap(s, existing);
      if (overlap) overlapCount++;
      const overlapNote = overlap
        ? `<div style="color:#C62828;font-size:11px;font-weight:600;">⚠️ overlapt met ${escapeHtml(overlap.session_name)} ${String(overlap.start_time).slice(0, 5)}-${String(overlap.end_time).slice(0, 5)} en wordt overgeslagen</div>`
        : '';
      return `<tr${overlap ? ' style="background:#FFF5F5"' : ''}>
        <td style="padding:7px 12px;border-bottom:1px solid var(--border)">${s.date}</td>
        <td style="padding:7px 12px;border-bottom:1px solid var(--border)">${DAY_NL[d.getDay()]}</td>
        <td style="padding:7px 12px;border-bottom:1px solid var(--border)">${s.start_time} – ${s.end_time}${overlapNote}</td>
        <td style="padding:7px 12px;border-bottom:1px solid var(--border)">${typeName}${s.edition ? ` <span style="color:#B23A0F;font-size:11px;font-weight:600;">✨ ${escapeHtml(s.edition)}</span>` : ''}${s.artist ? ` <span style="color:var(--muted);font-size:11px;">· met ${escapeHtml(s.artist)}</span>` : ''}${s.price_cents > 0 ? ` <span style="color:#7A5A00;font-size:11px;font-weight:600;">· €${(s.price_cents / 100).toFixed(2).replace('.', ',')} p.p.</span>` : ''}${s.price_cents === 0 ? ' <span style="color:#2E7D32;font-size:11px;font-weight:600;">· gratis</span>' : ''}</td>
      </tr>`;
    }).join('');
    const overlapBadge = overlapCount
      ? ` <span style="background:#C62828;color:#fff;font-size:10px;padding:1px 6px;border-radius:100px;margin-left:6px;">${overlapCount} MET OVERLAP</span>`
      : '';
    document.getElementById('gen-preview-label').innerHTML = `${slots.length} slots om aan te maken${freeBadge}${overlapBadge}`;
    document.getElementById('gen-preview').style.display = 'block';
  });

  document.getElementById('gen-create-btn').addEventListener('click', async () => {
    const slots   = buildSlotList();
    const btn     = document.getElementById('gen-create-btn');
    const resultEl = document.getElementById('gen-result');
    if (!slots?.length) return;

    if (genDurationMismatch() && !genDurationOverride) {
      updateGenDurationWarning();
      resultEl.style.color = '#C62828';
      resultEl.textContent = 'De duur wijkt af van de standaard. Pas de tijden aan, of bevestig hierboven dat het een uitzondering is.';
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Aanmaken…';
    resultEl.textContent = '';

    try {
      const res = await api('/slots/bulk', {
        method: 'POST',
        body: JSON.stringify({ slots }),
      });
      if (res.error) {
        resultEl.style.color = '#C62828';
        resultEl.textContent = res.error;
      } else {
        resultEl.style.color = res.skipped ? '#B26A00' : '#2E7D32';
        const overlapSkipped = res.conflicts?.length || 0;
        let msg = `✓ ${res.created} slots aangemaakt${overlapSkipped ? `, ${overlapSkipped} overgeslagen wegens overlap` : ''}.`;
        if (res.conflicts?.length) {
          const shown = res.conflicts.slice(0, 5).join(' · ');
          msg += ` (${shown}${res.conflicts.length > 5 ? ` en ${res.conflicts.length - 5} meer` : ''})`;
        }
        if (res.errors?.length) msg += ` ⚠️ ${res.errors.length} niet aangemaakt: ${res.errors.slice(0, 3).join(' · ')}${res.errors.length > 3 ? ' …' : ''}`;
        resultEl.textContent = msg;
        document.getElementById('gen-preview').style.display = 'none';
      }
    } catch {
      resultEl.style.color = '#C62828';
      resultEl.textContent = 'Fout bij aanmaken.';
    }
    btn.disabled = false;
    btn.textContent = 'Alles aanmaken';
  });

  // ─── Messages ─────────────────────────────────────────────────────────────

  function fmtDateTime(iso) {
    return new Date(iso).toLocaleString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  async function refreshUnreadBadge() {
    try {
      const data = await api('/messages/unread-count');
      const badge = document.getElementById('unread-badge');
      if (data.count > 0) { badge.textContent = data.count; badge.style.display = ''; }
      else badge.style.display = 'none';
    } catch {}
  }

  async function loadMessages() {
    const container = document.getElementById('messages-inbox');
    container.innerHTML = '<div class="loading">Laden…</div>';
    await refreshUnreadBadge();

    const msgs = await api('/messages');

    if (!msgs.length) {
      container.innerHTML = '<p style="color:var(--muted);padding:24px;">Geen berichten.</p>';
      return;
    }

    container.innerHTML = msgs.map(m => {
      const replies = (m.replies || []).map(r => `
        <div class="msg-bubble msg-bubble--${r.from_admin ? 'admin' : 'customer'}">
          <div class="msg-bubble__from" style="color:${r.from_admin ? 'var(--terra)' : 'var(--muted)'}">
            ${r.from_admin ? 'Soki team' : escapeHtml(m.user_name)} · ${fmtDateTime(r.created_at)}
          </div>
          ${escapeHtml(r.body)}
        </div>
      `).join('');

      return `
        <div class="msg-thread ${m.is_read ? '' : 'msg-thread--unread'}" id="msg-${m.id}">
          <div class="msg-thread__header" onclick="toggleMsg(${m.id})">
            <div>
              <div class="msg-thread__subject">${escapeHtml(m.subject)}</div>
              <div class="msg-thread__meta">${escapeHtml(m.user_name)} (${escapeHtml(m.user_email)}) · ${fmtDateTime(m.created_at)}${m.is_read ? '' : ' · <strong style="color:var(--terra)">Ongelezen</strong>'}</div>
            </div>
            <span style="color:var(--muted);font-size:18px;" id="msg-chevron-${m.id}">▼</span>
          </div>
          <div class="msg-thread__body" id="msg-body-${m.id}" style="display:none">
            <div class="msg-thread__text">${escapeHtml(m.body)}</div>
            ${replies}
            <div class="msg-reply-form">
              <textarea id="msg-reply-text-${m.id}" placeholder="Schrijf een antwoord…"></textarea>
              <button class="btn btn--primary btn--sm" onclick="sendReply(${m.id})" style="align-self:flex-end">Sturen</button>
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  window.toggleMsg = async function(id) {
    const body    = document.getElementById('msg-body-' + id);
    const chevron = document.getElementById('msg-chevron-' + id);
    const isOpen  = body.style.display !== 'none';
    body.style.display = isOpen ? 'none' : 'block';
    chevron.textContent = isOpen ? '▼' : '▲';
    if (!isOpen) {
      // Mark as read
      const thread = document.getElementById('msg-' + id);
      if (thread.classList.contains('msg-thread--unread')) {
        await api('/messages/' + id + '/read', { method: 'PATCH' });
        thread.classList.remove('msg-thread--unread');
        const meta = thread.querySelector('.msg-thread__meta');
        if (meta) meta.innerHTML = meta.innerHTML.replace(/ · <strong[^<]*<\/strong>/, '');
        refreshUnreadBadge();
      }
    }
  };

  window.sendReply = async function(id) {
    const textarea = document.getElementById('msg-reply-text-' + id);
    const body = textarea.value.trim();
    if (!body) return;
    textarea.disabled = true;
    try {
      await apiOk('/messages/' + id + '/reply', {
        method: 'POST',
        body: JSON.stringify({ body }),
      });
      loadMessages(); // Reload to show new reply
    } catch (e) {
      textarea.disabled = false;
      alert('Antwoord versturen mislukt: ' + (e.message || 'onbekende fout'));
    }
  };

  // ─── Staff management ─────────────────────────────────────────────────────

  const PERM_LABELS = {
    perm_revenue:   'Dashboard / Omzet',
    perm_bookings:  'Boekingen',
    perm_slots:     'Tijdslots beheren',
    perm_schedule:  'Rooster & inchecken',
    perm_customers: 'Klanten',
    perm_messages:  'Berichten',
    perm_generate:  'Slots genereren',
    perm_scan:      'Tickets scannen',
    perm_walkin:    'Walk-in boeken',
    perm_subscriptions: 'Abonnementen & strippenkaarten',
    perm_giftcards: 'Cadeaubonnen',
    perm_discounts: 'Kortingscodes',
  };

  async function loadStaff() {
    const container = document.getElementById('staff-list');
    container.innerHTML = '<div class="loading">Laden…</div>';
    const staff = await api('/staff');
    if (!staff.length) {
      container.innerHTML = '<p style="color:var(--muted);padding:24px;">Nog geen medewerkers aangemaakt.</p>';
      return;
    }
    container.innerHTML = staff.map(s => {
      const perms = Object.keys(PERM_LABELS).filter(k => s[k]).map(k => PERM_LABELS[k]).join(', ') || 'Geen toegang';
      return `
        <div class="table-card" style="margin-bottom:16px;">
          <div class="table-card__header" style="cursor:pointer" onclick="toggleStaffRow(${s.id})">
            <div>
              <strong>${escapeHtml(s.name)}</strong>
              <span style="color:var(--muted);font-size:13px;margin-left:8px;">${escapeHtml(s.email)}</span>
              ${s.is_active ? '' : '<span style="margin-left:8px;font-size:11px;background:#FFEBEE;color:#C62828;padding:2px 8px;border-radius:100px;font-weight:700;">Inactief</span>'}
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span style="font-size:13px;color:var(--muted);">${perms}</span>
              <span style="color:var(--muted);">▼</span>
            </div>
          </div>
          <div id="staff-row-${s.id}" style="display:none;padding:24px;border-top:1px solid var(--border);">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:20px;">
              ${Object.entries(PERM_LABELS).map(([k, label]) => `
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:14px;">
                  <input type="checkbox" data-staff="${s.id}" data-perm="${k}" ${s[k] ? 'checked' : ''} onchange="saveStaffPerms(${s.id})">
                  ${label}
                </label>
              `).join('')}
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:14px;">
                <input type="checkbox" data-staff="${s.id}" data-perm="is_active" ${s.is_active ? 'checked' : ''} onchange="saveStaffPerms(${s.id})">
                Account actief
              </label>
            </div>
            <div style="display:flex;gap:10px;flex-wrap:wrap;">
              <button class="btn btn--outline btn--sm" data-staff-reset="${s.id}" data-staff-name="${escapeHtml(s.name)}">Wachtwoord resetten</button>
              <button class="btn btn--outline btn--sm" data-staff-delete="${s.id}" data-staff-name="${escapeHtml(s.name)}" style="color:#C62828;border-color:#C62828;">Verwijderen</button>
            </div>
            <div id="staff-msg-${s.id}" style="font-size:13px;margin-top:10px;min-height:16px;"></div>
          </div>
        </div>
      `;
    }).join('');

    // Naam via data-attribuut i.p.v. inline onclick-string (quote in naam = JS-injectie)
    container.querySelectorAll('[data-staff-reset]').forEach(btn => {
      btn.addEventListener('click', () => window.resetStaffPassword(parseInt(btn.dataset.staffReset), btn.dataset.staffName));
    });
    container.querySelectorAll('[data-staff-delete]').forEach(btn => {
      btn.addEventListener('click', () => window.deleteStaffMember(parseInt(btn.dataset.staffDelete), btn.dataset.staffName));
    });
  }

  window.deleteStaffMember = async function(id, name) {
    if (!confirm(`Weet je zeker dat je ${name} wilt verwijderen? Dit kan niet ongedaan worden gemaakt.`)) return;
    const msgEl = document.getElementById('staff-msg-' + id);
    const res = await api('/staff/' + id, { method: 'DELETE' });
    if (res.error) { msgEl.style.color = '#C62828'; msgEl.textContent = res.error; return; }
    loadStaff();
  };

  window.toggleStaffRow = function(id) {
    const row = document.getElementById('staff-row-' + id);
    row.style.display = row.style.display === 'none' ? 'block' : 'none';
  };

  window.saveStaffPerms = async function(id) {
    const fields = { is_active: false };
    Object.keys(PERM_LABELS).forEach(k => { fields[k] = false; });
    document.querySelectorAll(`input[data-staff="${id}"]`).forEach(cb => {
      fields[cb.dataset.perm] = cb.checked;
    });
    const msgEl = document.getElementById('staff-msg-' + id);
    try {
      const res = await api('/staff/' + id, { method: 'PATCH', body: JSON.stringify(fields) });
      if (res.error) { msgEl.style.color = '#C62828'; msgEl.textContent = res.error; }
      else { msgEl.style.color = '#2E7D32'; msgEl.textContent = '✓ Opgeslagen'; setTimeout(() => { msgEl.textContent = ''; }, 2500); }
    } catch { msgEl.style.color = '#C62828'; msgEl.textContent = 'Fout bij opslaan'; }
  };

  window.resetStaffPassword = async function(id, name) {
    const pw = prompt(`Nieuw wachtwoord voor ${name}:`);
    if (!pw || pw.length < 8) { if (pw !== null) alert('Wachtwoord moet minimaal 8 tekens zijn.'); return; }
    const msgEl = document.getElementById('staff-msg-' + id);
    const res = await api('/staff/' + id + '/reset-password', { method: 'POST', body: JSON.stringify({ password: pw }) });
    if (res.error) { msgEl.style.color = '#C62828'; msgEl.textContent = res.error; }
    else { msgEl.style.color = '#2E7D32'; msgEl.textContent = '✓ Wachtwoord bijgewerkt'; setTimeout(() => { msgEl.textContent = ''; }, 3000); }
  };

  document.getElementById('staff-create-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn    = e.target.querySelector('button[type=submit]');
    const errEl  = document.getElementById('staff-create-err');
    const name   = document.getElementById('staff-name').value.trim();
    const email  = document.getElementById('staff-email').value.trim();
    const pw     = document.getElementById('staff-pw').value;
    errEl.textContent = '';
    if (!name || !email || !pw) { errEl.textContent = 'Vul alle velden in.'; return; }
    if (pw.length < 8) { errEl.textContent = 'Wachtwoord moet minimaal 8 tekens zijn.'; return; }
    btn.disabled = true;
    const res = await api('/staff', { method: 'POST', body: JSON.stringify({ name, email, password: pw }) });
    btn.disabled = false;
    if (res.error) { errEl.textContent = res.error; return; }
    e.target.reset();
    errEl.style.color = '#2E7D32';
    errEl.textContent = '✓ Medewerker aangemaakt';
    loadStaff();
    setTimeout(() => { errEl.textContent = ''; errEl.style.color = ''; }, 3000);
  });

  // Change own password (for staff users)
  const changeOwnPwForm = document.getElementById('change-own-pw-form');
  if (changeOwnPwForm) {
    changeOwnPwForm.addEventListener('submit', async e => {
      e.preventDefault();
      const oldPw  = document.getElementById('own-pw-old').value;
      const newPw  = document.getElementById('own-pw-new').value;
      const errEl  = document.getElementById('own-pw-err');
      errEl.textContent = '';
      if (newPw.length < 8) { errEl.textContent = 'Nieuw wachtwoord moet minimaal 8 tekens zijn.'; return; }
      const res = await api('/staff/change-own-password', { method: 'POST', body: JSON.stringify({ old_password: oldPw, new_password: newPw }) });
      if (res.error) { errEl.style.color = '#C62828'; errEl.textContent = res.error; }
      else { errEl.style.color = '#2E7D32'; errEl.textContent = '✓ Wachtwoord gewijzigd'; e.target.reset(); }
    });
  }

  // ─── Subscriptions view ────────────────────────────────────────────────────
  async function loadSubscriptions() {
    const listEl = document.getElementById('subscriptions-list');
    listEl.innerHTML = '<div class="loading" style="padding:24px;">Laden…</div>';

    let subs;
    try {
      subs = await api('/subscriptions');
    } catch { return; }

    if (!Array.isArray(subs) || !subs.length) {
      listEl.innerHTML = '<div style="padding:24px;color:var(--text-muted);font-size:14px;">Nog geen abonnementen.</div>';
      return;
    }

    const rows = subs.map(s => {
      const isPaused = s.status === 'paused';
      const statusLabel = { active: 'Actief', paused: 'Gepauzeerd', past_due: 'Achterstallig', expired: 'Verlopen' }[s.status] || s.status;
      const statusColor = isPaused ? '#B7791F' : s.status === 'active' ? '#2E7D32' : s.status === 'past_due' ? '#C62828' : 'var(--text-muted)';
      const periodEnd = s.current_period_end ? new Date(s.current_period_end).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }) : '–';
      const resumesAt = s.pause_resumes_at ? new Date(s.pause_resumes_at).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }) : null;
      // Credits: Unlimited heeft geen teller (credits_remaining is dan null)
      const subCredits = s.credits_remaining === null || s.credits_remaining === undefined
        ? '<span style="color:var(--text-muted);">Unlimited</span>'
        : `<strong>${String(parseFloat(s.credits_remaining)).replace('.', ',')}</strong>
           <button class="btn btn--outline" data-sub-credits="${s.id}" data-current="${parseFloat(s.credits_remaining)}" style="font-size:11px;padding:3px 8px;margin-left:6px;">Aanpassen</button>`;
      // Zelfcheck: periode doorgeschoven maar credits nog niet aangevuld
      const notRenewed = s.status === 'active' && s.credits_remaining !== null && s.credits_reset_at && s.current_period_end
        && new Date(s.credits_reset_at) < new Date(new Date(s.current_period_end).getTime() - 86400000);
      const creditsNote = notRenewed
        ? '<div style="font-size:11px;color:#C62828;font-weight:600;">Nog niet aangevuld voor deze periode</div>'
        : (s.credits_reset_at && s.credits_remaining !== null ? `<div style="font-size:11px;color:var(--text-muted);">Geldig t/m ${new Date(s.credits_reset_at).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' })}</div>` : '');
      const cancelledNote = s.cancel_at_period_end && s.status !== 'expired'
        ? `<div style="font-size:11px;color:#C62828;font-weight:600;">Opgezegd per einde periode</div>`
        : '';

      const action = isPaused
        ? `<button class="btn btn--primary" data-sub-resume="${s.id}" style="font-size:12px;padding:6px 12px;">Hervatten</button>`
        : `<button class="btn btn--outline" data-sub-pause="${s.id}" style="font-size:12px;padding:6px 12px;">Pauzeren</button>`;

      return `
        <tr>
          <td>
            <div style="font-weight:600;">${escapeHtml(s.user_name || '–')}</div>
            <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(s.user_email || '')}</div>
          </td>
          <td>${escapeHtml(s.plan_name)}</td>
          <td>${formatEur(s.price_cents)}</td>
          <td><span style="color:${statusColor};font-weight:600;font-size:13px;">${statusLabel}</span>${resumesAt ? `<div style="font-size:11px;color:var(--text-muted);">Hervat op ${resumesAt}</div>` : ''}${cancelledNote}</td>
          <td>${subCredits}${creditsNote}</td>
          <td>${periodEnd}</td>
          <td style="text-align:right;">${action}</td>
        </tr>`;
    }).join('');

    listEl.innerHTML = `
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead>
          <tr style="background:#f7f2ec;">
            <th style="text-align:left;padding:12px 16px;font-weight:600;color:var(--text-muted);border-bottom:1px solid rgba(0,0,0,.08);">Klant</th>
            <th style="text-align:left;padding:12px 16px;font-weight:600;color:var(--text-muted);border-bottom:1px solid rgba(0,0,0,.08);">Plan</th>
            <th style="text-align:left;padding:12px 16px;font-weight:600;color:var(--text-muted);border-bottom:1px solid rgba(0,0,0,.08);">Bedrag</th>
            <th style="text-align:left;padding:12px 16px;font-weight:600;color:var(--text-muted);border-bottom:1px solid rgba(0,0,0,.08);">Status</th>
            <th style="text-align:left;padding:12px 16px;font-weight:600;color:var(--text-muted);border-bottom:1px solid rgba(0,0,0,.08);">Credits</th>
            <th style="text-align:left;padding:12px 16px;font-weight:600;color:var(--text-muted);border-bottom:1px solid rgba(0,0,0,.08);">Periode eindigt</th>
            <th style="text-align:right;padding:12px 16px;font-weight:600;color:var(--text-muted);border-bottom:1px solid rgba(0,0,0,.08);">Actie</th>
          </tr>
        </thead>
        <tbody style="[&_td]:padding:12px 16px;[&_td]:border-bottom:1px solid rgba(0,0,0,.05);">${rows.replace(/<td>/g, '<td style="padding:12px 16px;border-bottom:1px solid rgba(0,0,0,.05);">').replace(/<td style="text-align:right/g, '<td style="padding:12px 16px;border-bottom:1px solid rgba(0,0,0,.05);text-align:right')}</tbody>
      </table>`;

    listEl.querySelectorAll('[data-sub-pause]').forEach(btn => {
      btn.addEventListener('click', () => pauseSubscription(btn.dataset.subPause));
    });
    listEl.querySelectorAll('[data-sub-resume]').forEach(btn => {
      btn.addEventListener('click', () => resumeSubscription(btn.dataset.subResume));
    });
    listEl.querySelectorAll('[data-sub-credits]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const input = prompt('Nieuw aantal credits (hele of halve credits, bijv. 3 of 1,5):', String(btn.dataset.current).replace('.', ','));
        if (input === null) return;
        const credits = parseFloat(String(input).replace(',', '.'));
        if (!isFinite(credits)) { alert('Vul een getal in, bijv. 4 of 1,5.'); return; }
        try {
          const r = await api('/subscriptions/' + btn.dataset.subCredits + '/credits', { method: 'PATCH', body: JSON.stringify({ credits }) });
          if (!r.ok) { alert(r.error || 'Aanpassen mislukt.'); return; }
          loadSubscriptions();
        } catch { alert('Aanpassen mislukt.'); }
      });
    });
  }

  // ─── Verkochte strippenkaarten ────────────────────────────────────────────
  async function loadPunchPasses() {
    const el = document.getElementById('punch-passes-list');
    el.innerHTML = '<div class="loading" style="padding:24px;">Laden…</div>';

    let passes;
    try {
      passes = await api('/punch-passes');
    } catch { return; }

    if (!Array.isArray(passes) || !passes.length) {
      el.innerHTML = '<div style="padding:24px;color:var(--text-muted);font-size:14px;">Nog geen strippenkaarten verkocht.</div>';
      return;
    }

    const fmtCredits = (n) => {
      const v = parseFloat(n);
      return Number.isInteger(v) ? String(v) : v.toFixed(1).replace('.', ',');
    };
    const td = 'padding:12px 16px;border-bottom:1px solid rgba(0,0,0,.05);';
    const th = 'text-align:left;padding:12px 16px;font-weight:600;color:var(--text-muted);border-bottom:1px solid rgba(0,0,0,.08);';

    const rows = passes.map(p => {
      const expired = new Date(p.expires_at) < new Date();
      const status = p.refunded_at ? ['Terugbetaald', 'var(--text-muted)']
        : expired ? ['Verlopen', '#C62828']
        : parseFloat(p.credits_remaining) <= 0 ? ['Op', 'var(--text-muted)']
        : ['Actief', '#2E7D32'];
      const dateFmt = (d) => new Date(d).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' });
      return `
        <tr>
          <td style="${td}">
            <div style="font-weight:600;">${escapeHtml(p.user_name || '–')}</div>
            <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(p.user_email || '')}</div>
          </td>
          <td style="${td}"><strong>${fmtCredits(p.credits_remaining)}</strong> van ${fmtCredits(p.credits)}</td>
          <td style="${td}">${formatEur(p.price_cents)}</td>
          <td style="${td}">${dateFmt(p.created_at)}</td>
          <td style="${td}">${dateFmt(p.expires_at)}</td>
          <td style="${td}"><span style="color:${status[1]};font-weight:600;font-size:13px;">${status[0]}</span></td>
        </tr>`;
    }).join('');

    el.innerHTML = `
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead>
          <tr style="background:#f7f2ec;">
            <th style="${th}">Klant</th>
            <th style="${th}">Credits over</th>
            <th style="${th}">Betaald</th>
            <th style="${th}">Gekocht op</th>
            <th style="${th}">Geldig tot</th>
            <th style="${th}">Status</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  // ─── Punch pass bundles (strippenkaart) ───────────────────────────────────
  async function loadPunchBundles() {
    const el = document.getElementById('punch-bundles-editor');
    if (!el) return;
    el.innerHTML = '<div class="loading">Laden…</div>';

    let bundles;
    try {
      bundles = await api('/punch-bundles');
    } catch { el.innerHTML = '<div style="color:var(--text-muted);font-size:13px;">Kon strippenkaarten niet laden.</div>'; return; }

    if (!Array.isArray(bundles) || !bundles.length) {
      el.innerHTML = '<div style="color:var(--text-muted);font-size:13px;">Geen strippenkaart-bundels gevonden.</div>';
      return;
    }

    el.innerHTML = bundles.map(b => `
      <div style="display:flex;align-items:flex-end;gap:14px;flex-wrap:wrap;" data-bundle-row="${b.id}">
        <div>
          <label style="display:block;font-size:12px;color:var(--text-muted);margin-bottom:4px;">Naam</label>
          <div style="font-weight:600;padding:8px 0;">${escapeHtml(b.name)}</div>
        </div>
        <div>
          <label style="display:block;font-size:12px;color:var(--text-muted);margin-bottom:4px;">Credits</label>
          <input type="number" step="0.5" min="0.5" data-pb-credits value="${Number(b.credits)}" style="width:90px;padding:8px 10px;border:1px solid rgba(0,0,0,.15);border-radius:6px;font-size:13px;" />
        </div>
        <div>
          <label style="display:block;font-size:12px;color:var(--text-muted);margin-bottom:4px;">Prijs (&euro;)</label>
          <input type="number" step="0.01" min="0.01" data-pb-price value="${(b.price_cents / 100).toFixed(2)}" style="width:110px;padding:8px 10px;border:1px solid rgba(0,0,0,.15);border-radius:6px;font-size:13px;" />
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:13px;padding:8px 0;cursor:pointer;">
          <input type="checkbox" data-pb-active ${b.is_active ? 'checked' : ''} /> Te koop op de site
        </label>
        <button class="btn btn--primary" data-pb-save style="font-size:13px;padding:8px 16px;">Opslaan</button>
        <span data-pb-msg style="font-size:12px;"></span>
      </div>
      <div style="margin-top:10px;font-size:12px;color:var(--text-muted);">
        De prijs geldt direct voor nieuwe aankopen (handig voor tijdelijke acties). Al verkochte kaarten veranderen niet mee.
      </div>`).join('');

    el.querySelectorAll('[data-bundle-row]').forEach(row => {
      row.querySelector('[data-pb-save]').addEventListener('click', async () => {
        const msg = row.querySelector('[data-pb-msg]');
        const credits = parseFloat(row.querySelector('[data-pb-credits]').value);
        const priceEur = parseFloat(String(row.querySelector('[data-pb-price]').value).replace(',', '.'));
        const isActive = row.querySelector('[data-pb-active]').checked;
        if (!(credits > 0) || !(priceEur > 0)) {
          msg.textContent = 'Vul geldige credits en een prijs in.';
          msg.style.color = '#C62828';
          return;
        }
        try {
          const res = await api(`/punch-bundles/${row.dataset.bundleRow}`, {
            method: 'PUT',
            body: JSON.stringify({ credits, price_cents: Math.round(priceEur * 100), is_active: isActive }),
          });
          if (res && res.error) throw new Error(res.error);
          msg.textContent = 'Opgeslagen ✓';
          msg.style.color = '#2E7D32';
        } catch (e) {
          msg.textContent = e.message || 'Opslaan mislukt';
          msg.style.color = '#C62828';
        }
      });
    });
  }

  // ─── Gift cards ───────────────────────────────────────────────────────────
  async function loadGiftCards() {
    const listEl = document.getElementById('giftcards-list');
    listEl.innerHTML = '<div class="loading" style="padding:24px;">Laden…</div>';

    let cards;
    try {
      cards = await api('/gift-cards');
    } catch { return; }

    if (!Array.isArray(cards) || !cards.length) {
      listEl.innerHTML = '<div style="padding:24px;color:var(--text-muted);font-size:14px;">Nog geen cadeaubonnen verkocht.</div>';
      return;
    }

    const fmtD = d => d ? new Date(d).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }) : '–';

    const td = 'padding:12px 16px;border-bottom:1px solid rgba(0,0,0,.05);';
    const rows = cards.map(c => {
      const expired = c.expires_at && new Date(c.expires_at) < new Date();
      let label, color;
      if (c.status === 'pending')                       { label = 'Niet betaald'; color = '#B7791F'; }
      else if (c.status === 'depleted' || c.remaining_amount_cents <= 0) { label = 'Opgebruikt'; color = 'var(--text-muted)'; }
      else if (expired)                                 { label = 'Verlopen';     color = '#C62828'; }
      else                                              { label = 'Actief';       color = '#2E7D32'; }

      const saldo = c.remaining_amount_cents < c.initial_amount_cents
        ? `${formatEur(c.remaining_amount_cents)} <span style="font-size:11px;color:var(--text-muted);">van ${formatEur(c.initial_amount_cents)}</span>`
        : formatEur(c.initial_amount_cents);

      return `
        <tr${c.message ? ` title="Bericht: ${escapeHtml(c.message)}"` : ''}>
          <td style="${td}font-family:monospace;font-weight:600;">${escapeHtml(c.code)}</td>
          <td style="${td}">
            <div style="font-weight:600;">${escapeHtml(c.purchaser_name || '–')}</div>
            <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(c.purchaser_email || '')}</div>
          </td>
          <td style="${td}">
            <div style="font-weight:600;">${escapeHtml(c.recipient_name || '–')}</div>
            <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(c.recipient_email || '')}</div>
          </td>
          <td style="${td}">${saldo}</td>
          <td style="${td}"><span style="color:${color};font-weight:600;font-size:13px;">${label}</span></td>
          <td style="${td}">${fmtD(c.created_at)}</td>
          <td style="${td}">${fmtD(c.expires_at)}</td>
        </tr>`;
    }).join('');

    const th = 'text-align:left;padding:12px 16px;font-weight:600;color:var(--text-muted);border-bottom:1px solid rgba(0,0,0,.08);';
    listEl.innerHTML = `
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead>
          <tr style="background:#f7f2ec;">
            <th style="${th}">Code</th>
            <th style="${th}">Koper</th>
            <th style="${th}">Ontvanger</th>
            <th style="${th}">Saldo</th>
            <th style="${th}">Status</th>
            <th style="${th}">Gekocht</th>
            <th style="${th}">Verloopt</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  // ─── Kortingscodes ────────────────────────────────────────────────────────
  async function loadDiscounts() {
    const body = document.getElementById('discounts-table-body');
    body.innerHTML = '<tr><td colspan="7" style="padding:24px;color:var(--text-muted);">Laden…</td></tr>';

    let codes;
    try {
      codes = await api('/discount-codes');
    } catch { return; }

    if (!Array.isArray(codes) || !codes.length) {
      body.innerHTML = '<tr><td colspan="7" style="padding:24px;color:var(--text-muted);font-size:14px;">Nog geen kortingscodes aangemaakt.</td></tr>';
      return;
    }

    const fmtD = d => d ? new Date(d).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }) : '–';
    const appliesLabel = { both: 'Boekingen + strippenkaart', booking: 'Alleen boekingen', punch_pass: 'Alleen strippenkaart' };
    const td = 'padding:12px 16px;border-bottom:1px solid rgba(0,0,0,.05);';

    body.innerHTML = codes.map(c => {
      const expired = c.valid_until && new Date(c.valid_until).setHours(23, 59, 59, 999) < Date.now();
      const depleted = c.max_uses !== null && c.use_count >= c.max_uses;
      let label, color;
      if (!c.is_active)      { label = 'Inactief';   color = 'var(--text-muted)'; }
      else if (expired)      { label = 'Verlopen';   color = '#C62828'; }
      else if (depleted)     { label = 'Opgebruikt'; color = 'var(--text-muted)'; }
      else                   { label = 'Actief';     color = '#2E7D32'; }

      const korting = c.discount_pct ? `${c.discount_pct}%` : formatEur(c.discount_cents || 0);
      const gebruikt = c.max_uses !== null ? `${c.use_count} / ${c.max_uses}` : String(c.use_count);
      const onceTag = c.once_per_customer ? ' <span style="font-size:11px;color:var(--text-muted);">1x p.k.</span>' : '';

      return `
        <tr>
          <td style="${td}font-family:monospace;font-weight:600;">${escapeHtml(c.code)}</td>
          <td style="${td}">${korting}</td>
          <td style="${td}">${appliesLabel[c.applies_to] || c.applies_to}</td>
          <td style="${td}">${fmtD(c.valid_until)}</td>
          <td style="${td}">${gebruikt}${onceTag}</td>
          <td style="${td}"><span style="color:${color};font-weight:600;font-size:13px;">${label}</span></td>
          <td style="${td}"><button class="btn btn--sm" data-discount-toggle="${c.id}" data-active="${c.is_active ? '1' : '0'}">${c.is_active ? 'Deactiveren' : 'Activeren'}</button></td>
        </tr>`;
    }).join('');

    body.querySelectorAll('[data-discount-toggle]').forEach(btn => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const res = await api(`/discount-codes/${btn.dataset.discountToggle}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_active: btn.dataset.active !== '1' }),
        });
        btn.disabled = false;
        if (res && res.error) { alert('Wijzigen mislukt: ' + res.error); return; }
        loadDiscounts();
      });
    });
  }

  const discountForm = document.getElementById('discount-create-form');
  if (discountForm) discountForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('discount-create-err');
    errEl.textContent = '';

    const payload = {
      code: document.getElementById('dc-code').value.trim(),
      discount_type: document.getElementById('dc-type').value,
      value: parseFloat(document.getElementById('dc-value').value),
      applies_to: document.getElementById('dc-applies').value,
      valid_until: document.getElementById('dc-valid-until').value || null,
      max_uses: document.getElementById('dc-max-uses').value ? parseInt(document.getElementById('dc-max-uses').value) : null,
      once_per_customer: document.getElementById('dc-once').checked,
    };

    const submitBtn = discountForm.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    try {
      const res = await api('/discount-codes', { method: 'POST', body: JSON.stringify(payload) });
      if (res && res.error) { errEl.textContent = res.error; return; }
      discountForm.reset();
      loadDiscounts();
    } catch (err) {
      errEl.textContent = err.message || 'Aanmaken mislukt';
    } finally {
      submitBtn.disabled = false;
    }
  });

  async function pauseSubscription(id) {
    if (!confirm('Weet je zeker dat je dit abonnement wilt pauzeren?')) return;
    const resumesAt = document.getElementById('subs-resumes-at').value || undefined;
    const res = await api(`/subscriptions/${id}/pause`, { method: 'PATCH', body: JSON.stringify({ resumes_at: resumesAt }) });
    if (res.error) { alert('Pauzeren mislukt: ' + res.error); return; }
    loadSubscriptions();
  }

  async function resumeSubscription(id) {
    if (!confirm('Weet je zeker dat je dit abonnement wilt hervatten?')) return;
    const res = await api(`/subscriptions/${id}/resume`, { method: 'PATCH' });
    if (res.error) { alert('Hervatten mislukt: ' + res.error); return; }
    loadSubscriptions();
  }

  const pauseAllBtn = document.getElementById('subs-pause-all');
  if (pauseAllBtn) pauseAllBtn.addEventListener('click', async () => {
    const resumesAt = document.getElementById('subs-resumes-at').value || undefined;
    const msg = resumesAt
      ? `Alle actieve abonnementen pauzeren tot ${resumesAt}? Facturatie wordt gestopt.`
      : 'ALLE actieve abonnementen pauzeren? Facturatie wordt gestopt tot handmatig hervat.';
    if (!confirm(msg)) return;
    pauseAllBtn.disabled = true;
    const res = await api('/subscriptions/pause-all', { method: 'POST', body: JSON.stringify({ resumes_at: resumesAt }) });
    pauseAllBtn.disabled = false;
    if (res.error) { alert('Bulk pauzeren mislukt: ' + res.error); return; }
    alert(`${res.count} abonnement(en) gepauzeerd.` + (res.failed?.length ? `\n${res.failed.length} mislukt.` : ''));
    loadSubscriptions();
  });

  const resumeAllBtn = document.getElementById('subs-resume-all');
  if (resumeAllBtn) resumeAllBtn.addEventListener('click', async () => {
    if (!confirm('Alle gepauzeerde abonnementen hervatten?')) return;
    resumeAllBtn.disabled = true;
    const res = await api('/subscriptions/resume-all', { method: 'POST' });
    resumeAllBtn.disabled = false;
    if (res.error) { alert('Bulk hervatten mislukt: ' + res.error); return; }
    alert(`${res.count} abonnement(en) hervat.` + (res.failed?.length ? `\n${res.failed.length} mislukt.` : ''));
    loadSubscriptions();
  });

  // ─── Walk-in booking flow ────────────────────────────────────────────────
  let walkinUser = null;
  let walkinSlot = null;
  let walkinPollTimer = null;

  // Servermeldingen van de walk-in-endpoints leesbaar maken in beide talen
  function walkinError(msg) {
    const m = String(msg || '');
    let x;
    if (m === 'name and email are required') return tr('Vul naam en e-mail in.', 'Enter a name and email address.');
    if (m === 'invalid email') return tr('Ongeldig e-mailadres.', 'Invalid email address.');
    if (/^group_size must be/.test(m)) return tr('Groepsgrootte moet tussen 1 en 15 liggen.', 'Group size must be between 1 and 15.');
    if ((x = m.match(/^Only (\d+) spot/))) return tr(`Nog maar ${x[1]} plek(ken) vrij.`, `Only ${x[1]} spot(s) left.`);
    if (m === 'Slot not found') return tr('Sessie niet gevonden.', 'Session not found.');
    if (m === 'Stripe checkout failed') return tr('Betaallink aanmaken mislukt.', 'Creating the payment link failed.');
    return m;
  }

  function resetWalkin() {
    walkinUser = null;
    walkinSlot = null;
    if (walkinPollTimer) { clearInterval(walkinPollTimer); walkinPollTimer = null; }
    ['walkin-name','walkin-email'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    const groupEl = document.getElementById('walkin-group'); if (groupEl) groupEl.value = 1;
    document.getElementById('walkin-step-customer').style.display = '';
    document.getElementById('walkin-step-slot').style.display = 'none';
    document.getElementById('walkin-step-pay').style.display = 'none';
    document.getElementById('walkin-step-result').style.display = 'none';
    document.getElementById('walkin-user-msg').textContent = '';
    document.getElementById('walkin-confirm-msg').textContent = '';
  }

  function bindWalkin() {
    const userNextBtn = document.getElementById('walkin-user-next');
    if (!userNextBtn) return; // view not present

    userNextBtn.addEventListener('click', async () => {
      const name  = document.getElementById('walkin-name').value.trim();
      const email = document.getElementById('walkin-email').value.trim();
      const msg   = document.getElementById('walkin-user-msg');
      msg.style.color = 'var(--text-muted)';
      msg.textContent = tr('Bezig…', 'Working…');
      const res = await api('/walkin/find-or-create-user', { method: 'POST', body: JSON.stringify({ name, email }) });
      if (res.error) { msg.style.color = '#C62828'; msg.textContent = walkinError(res.error); return; }
      walkinUser = res.user;
      msg.textContent = '';
      document.getElementById('walkin-user-label').textContent = `${walkinUser.name} (${walkinUser.email})` + (res.created ? tr(' - nieuw account', ' - new account') : tr(' - bestaand account', ' - existing account'));
      document.getElementById('walkin-step-customer').style.display = 'none';
      document.getElementById('walkin-step-slot').style.display = '';
      loadWalkinSlots();
    });

    document.getElementById('walkin-user-change').addEventListener('click', e => {
      e.preventDefault();
      walkinUser = null; walkinSlot = null;
      document.getElementById('walkin-step-slot').style.display = 'none';
      document.getElementById('walkin-step-pay').style.display = 'none';
      document.getElementById('walkin-step-customer').style.display = '';
    });

    document.getElementById('walkin-confirm').addEventListener('click', confirmWalkin);
    document.getElementById('walkin-restart').addEventListener('click', resetWalkin);
  }

  async function loadWalkinSlots() {
    const listEl = document.getElementById('walkin-slots-list');
    listEl.innerHTML = `<div style="padding:16px;color:var(--text-muted);font-size:13px;">${tr('Slots laden…', 'Loading sessions…')}</div>`;
    const slots = await api('/walkin/upcoming-slots');
    if (!Array.isArray(slots) || !slots.length) {
      listEl.innerHTML = `<div style="padding:16px;color:var(--text-muted);font-size:13px;">${tr('Geen aankomende sessies met vrije plekken.', 'No upcoming sessions with free spots.')}</div>`;
      return;
    }
    listEl.innerHTML = slots.map(s => {
      const dateFmt = new Date(s.date).toLocaleDateString(uiLocale(), { weekday: 'short', day: 'numeric', month: 'short' });
      const price = formatEur(s.price_cents);
      return `<label style="display:grid;grid-template-columns:auto 1fr auto auto;gap:12px;align-items:center;padding:10px 14px;border-bottom:1px solid rgba(0,0,0,.05);cursor:pointer;">
        <input type="radio" name="walkin-slot" data-slot-id="${s.id}" data-price="${s.price_cents}" data-name="${escapeHtml(s.session_name)}" />
        <div><strong>${escapeHtml(s.session_name)}</strong>${s.edition ? ` <span style="font-size:11px;font-weight:600;color:#B23A0F;">✨ ${escapeHtml(s.edition)}</span>` : ''}<div style="font-size:11px;color:var(--text-muted);">${dateFmt} · ${s.start_time}–${s.end_time}</div></div>
        <span style="font-size:12px;color:var(--text-muted);">${s.spots_left} ${tr('vrij', 'free')}</span>
        <span style="font-weight:600;">${price}</span>
      </label>`;
    }).join('');
    listEl.querySelectorAll('input[type=radio]').forEach(r => {
      r.addEventListener('change', () => {
        walkinSlot = { id: parseInt(r.dataset.slotId), price_cents: parseInt(r.dataset.price), name: r.dataset.name };
        document.getElementById('walkin-step-pay').style.display = '';
      });
    });
  }

  async function confirmWalkin() {
    if (!walkinUser || !walkinSlot) return;
    const group = parseInt(document.getElementById('walkin-group').value) || 1;
    const mode  = document.querySelector('input[name=walkin-pay]:checked').value;
    const btn   = document.getElementById('walkin-confirm');
    const msg   = document.getElementById('walkin-confirm-msg');
    btn.disabled = true; msg.style.color = ''; msg.textContent = tr('Boeking aanmaken…', 'Creating booking…');
    const res = await api('/walkin/book', { method: 'POST', body: JSON.stringify({
      user_id: walkinUser.id, slot_id: walkinSlot.id, group_size: group, payment_mode: mode,
    })});
    btn.disabled = false;
    if (res.error) { msg.style.color = '#C62828'; msg.textContent = walkinError(res.error); return; }
    msg.textContent = '';
    document.getElementById('walkin-step-pay').style.display = 'none';
    document.getElementById('walkin-step-result').style.display = '';
    if (mode === 'free') {
      document.getElementById('walkin-result-body').innerHTML =
        `<div style="font-size:36px;">✓</div>
         <div style="margin-top:6px;font-weight:600;color:var(--brown);">${tr('Gratis boeking bevestigd', 'Free booking confirmed')}</div>
         <div style="font-size:13px;color:var(--text-muted);margin-top:4px;">${tr('Boeking', 'Booking')} #${res.booking_id} - ${escapeHtml(walkinSlot.name)}</div>`;
    } else {
      renderWalkinQR(res.booking_id, res.checkout_url, res.hold_until);
    }
  }

  function renderWalkinQR(bookingId, checkoutUrl, holdUntil) {
    const body = document.getElementById('walkin-result-body');
    body.innerHTML = `
      <div style="font-weight:600;color:var(--brown);margin-bottom:6px;">${tr('Scan om te betalen', 'Scan to pay')}</div>
      <div style="font-size:12px;color:var(--text-muted);margin-bottom:14px;">${tr('Klant scant met telefoon en betaalt via Stripe.', 'The guest scans with their phone and pays via Stripe.')}</div>
      <canvas id="walkin-qr" style="background:#fff;padding:12px;border-radius:8px;"></canvas>
      <div style="margin-top:12px;font-size:12px;color:var(--text-muted);">
        ${tr('Slot gereserveerd tot', 'Spot reserved until')} <strong id="walkin-hold-until"></strong>
      </div>
      <div id="walkin-poll-status" style="margin-top:14px;font-size:13px;color:var(--terra);font-weight:600;">${tr('Wachten op betaling…', 'Waiting for payment…')}</div>
      <div style="margin-top:8px;font-size:11px;">
        <a href="${checkoutUrl}" target="_blank" style="color:var(--terra);">${tr('of open link handmatig', 'or open the link manually')}</a>
      </div>`;
    if (window.QRCode && window.QRCode.toCanvas) {
      window.QRCode.toCanvas(document.getElementById('walkin-qr'), checkoutUrl, { width: 220, margin: 1 });
    }
    if (holdUntil) {
      document.getElementById('walkin-hold-until').textContent =
        new Date(holdUntil).toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' });
    }
    if (walkinPollTimer) clearInterval(walkinPollTimer);
    walkinPollTimer = setInterval(async () => {
      if (!adminToken) { clearInterval(walkinPollTimer); walkinPollTimer = null; return; }
      let s;
      try { s = await api(`/walkin/booking/${bookingId}/status`); } catch { return; }
      if (s.status === 'confirmed' || s.payment_status === 'succeeded') {
        clearInterval(walkinPollTimer); walkinPollTimer = null;
        body.innerHTML = `<div style="font-size:44px;color:#2E7D32;">✓</div>
          <div style="margin-top:8px;font-weight:600;color:var(--brown);">${tr('Betaling ontvangen!', 'Payment received!')}</div>
          <div style="font-size:13px;color:var(--text-muted);margin-top:4px;">${tr('Boeking', 'Booking')} #${bookingId} ${tr('bevestigd.', 'confirmed.')}</div>`;
      } else if (s.status === 'cancelled') {
        clearInterval(walkinPollTimer); walkinPollTimer = null;
        body.innerHTML = `<div style="font-size:36px;color:#C62828;">✕</div>
          <div style="margin-top:6px;font-weight:600;color:var(--brown);">${tr('Reservering verlopen', 'Reservation expired')}</div>
          <div style="font-size:13px;color:var(--text-muted);margin-top:4px;">${tr('Het slot is vrijgegeven omdat de betaling niet op tijd binnenkwam.', 'The spot has been released because the payment did not arrive in time.')}</div>`;
      }
    }, 3000);
  }

  bindWalkin();

  // ─── Ticketscanner (check-in via camera) ──────────────────────────────────
  const scanOverlayEl = document.getElementById('scan-overlay');
  const scanVideoEl   = document.getElementById('scan-video');
  const scanCanvasEl  = document.createElement('canvas');
  const scanCtx       = scanCanvasEl.getContext('2d', { willReadFrequently: true });
  let scanStream = null, scanActive = false;

  function resetTicketScan() {
    document.getElementById('scan-result').innerHTML = '';
  }

  document.getElementById('scan-start').addEventListener('click', startTicketScan);
  document.getElementById('scan-cancel').addEventListener('click', stopTicketScan);

  function startTicketScan() {
    resetTicketScan();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showScanResult('bad', tr('Camera niet beschikbaar', 'Camera not available'), tr('Gebruik een telefoon of tablet met camera.', 'Use a phone or tablet with a camera.'));
      return;
    }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
      .then(s => {
        scanStream = s;
        scanVideoEl.srcObject = s;
        scanVideoEl.play();
        scanOverlayEl.classList.add('open');
        scanActive = true;
        requestAnimationFrame(scanTick);
      })
      .catch(() => showScanResult('bad', tr('Geen toegang tot camera', 'No camera access'), tr('Geef de browser/app toestemming om de camera te gebruiken en probeer opnieuw.', 'Allow the browser/app to use the camera and try again.')));
  }

  function stopTicketScan() {
    scanActive = false;
    scanOverlayEl.classList.remove('open');
    if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
  }

  function scanTick() {
    if (!scanActive) return;
    if (scanVideoEl.readyState === scanVideoEl.HAVE_ENOUGH_DATA && window.jsQR) {
      scanCanvasEl.width  = scanVideoEl.videoWidth;
      scanCanvasEl.height = scanVideoEl.videoHeight;
      scanCtx.drawImage(scanVideoEl, 0, 0);
      const img  = scanCtx.getImageData(0, 0, scanCanvasEl.width, scanCanvasEl.height);
      const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
      if (code && code.data) { stopTicketScan(); handleTicketCode(code.data); return; }
    }
    requestAnimationFrame(scanTick);
  }

  async function handleTicketCode(text) {
    let bid = null, sig = null;
    try {
      const u = new URL(text, location.origin);
      bid = u.searchParams.get('bid');
      sig = u.searchParams.get('sig');
    } catch {}
    if (!bid || !sig) { showScanResult('bad', tr('Geen SOKI-ticket', 'Not a SOKI ticket'), tr('Deze QR-code is geen geldig SOKI-ticket.', 'This QR code is not a valid SOKI ticket.')); return; }

    document.getElementById('scan-result').innerHTML = `<div class="scan-result warn">${tr('Controleren…', 'Checking…')}</div>`;
    let b;
    try {
      const res = await fetch(`/api/checkin/${encodeURIComponent(bid)}?sig=${encodeURIComponent(sig)}`);
      b = await res.json();
      if (!res.ok) {
        const msg = b.status === 'cancelled' ? tr('Deze boeking is geannuleerd.', 'This booking has been cancelled.') : (b.error || tr('Ongeldig ticket.', 'Invalid ticket.'));
        showScanResult('bad', tr('Ticket niet geldig', 'Ticket not valid'), escapeHtml(msg));
        return;
      }
    } catch {
      showScanResult('bad', tr('Verbindingsfout', 'Connection error'), tr('Probeer opnieuw.', 'Please try again.'));
      return;
    }

    const day     = String(b.date).slice(0, 10);
    const today   = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam' }).format(new Date());
    const d       = day.split('-').map(Number);
    const dateStr = new Date(d[0], d[1] - 1, d[2]).toLocaleDateString(uiLocale(), { weekday: 'long', day: 'numeric', month: 'long' });
    const details =
      '<table>' +
      '<tr><td>' + tr('Naam', 'Name') + '</td><td><strong>' + escapeHtml(b.customer_name) + '</strong></td></tr>' +
      '<tr><td>' + tr('Sessie', 'Session') + '</td><td>' + escapeHtml(b.session_name) + '</td></tr>' +
      '<tr><td>' + tr('Wanneer', 'When') + '</td><td>' + escapeHtml(dateStr) + ' · ' + escapeHtml(String(b.start_time).slice(0, 5)) + '–' + escapeHtml(String(b.end_time).slice(0, 5)) + '</td></tr>' +
      '<tr><td>' + tr('Personen', 'People') + '</td><td>' + b.group_size + '</td></tr>' +
      ((b.kantine_addon_cents || 0) > 0 ? '<tr><td>Combi</td><td>' + tr('Diner Kantine', 'Kantine dinner') + ' ✓ (' + b.group_size + 'x)</td></tr>' : '') +
      '</table>' +
      (day !== today ? '<strong>' + tr('Let op: dit ticket is voor ' + escapeHtml(dateStr) + ', niet vandaag.', 'Note: this ticket is for ' + escapeHtml(dateStr) + ', not today.') + '</strong>' : '');

    if (b.checked_in) {
      showScanResult('warn', tr('Al ingecheckt', 'Already checked in'), details);
    } else if (day !== today) {
      // Niet groen: een ticket voor een andere dag mag alleen bewust worden ingecheckt
      showScanResult('warn', day < today ? tr('Ticket voor een eerdere dag', 'Ticket for an earlier day') : tr('Ticket voor een andere dag', 'Ticket for another day'), details, { bid, sig, name: b.customer_name, otherDay: dateStr });
    } else {
      showScanResult('ok', tr('Geldig ticket', 'Valid ticket'), details, { bid, sig, name: b.customer_name });
    }
  }

  function showScanResult(type, title, bodyHtml, checkin) {
    let html = '<div class="scan-result ' + type + '"><span class="big">' + title + '</span>' + bodyHtml + '</div>';
    if (checkin) html += '<button class="btn btn--primary" id="scan-checkin-btn" style="width:100%;margin-top:10px;">' + tr('✓ Inchecken', '✓ Check in') + '</button>';
    html += '<button class="btn btn--outline" id="scan-again-btn" style="width:100%;margin-top:10px;">' + tr('Scan volgende', 'Scan next') + '</button>';
    document.getElementById('scan-result').innerHTML = html;
    const cb = document.getElementById('scan-checkin-btn');
    if (cb) cb.addEventListener('click', () => doTicketCheckin(checkin, cb));
    document.getElementById('scan-again-btn').addEventListener('click', startTicketScan);
  }

  async function doTicketCheckin(c, btnEl) {
    if (c.otherDay && !confirm(tr('Dit ticket is voor ' + c.otherDay + ', niet voor vandaag. Toch inchecken?', 'This ticket is for ' + c.otherDay + ', not today. Check in anyway?'))) return;
    btnEl.disabled = true;
    try {
      const res = await fetch(`/api/checkin/${encodeURIComponent(c.bid)}?sig=${encodeURIComponent(c.sig)}`, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + adminToken },
      });
      const out = await res.json();
      if (!res.ok) {
        btnEl.disabled = false;
        const msg = out.error === 'Booking is not confirmed' ? tr('Deze boeking is nog niet betaald of bevestigd.', 'This booking has not been paid or confirmed yet.') : (out.error || tr('Probeer opnieuw.', 'Please try again.'));
        showScanResult('bad', tr('Inchecken mislukt', 'Check-in failed'), escapeHtml(msg));
        return;
      }
      showScanResult('ok', tr('✓ Ingecheckt', '✓ Checked in'), escapeHtml(c.name) + tr(' is ingecheckt. Fijne sessie!', ' is checked in. Enjoy the session!') + '<br><span style="font-size:12px;opacity:.8;">' + tr('Camera gaat zo weer aan voor de volgende gast…', 'Camera restarts for the next guest…') + '</span>');
      // Na een geslaagde check-in vanzelf door naar de volgende gast, tenzij
      // de medewerker intussen iets anders doet
      const shown = document.getElementById('scan-result').innerHTML;
      setTimeout(() => {
        if (document.getElementById('view-scan').classList.contains('active')
            && document.getElementById('scan-result').innerHTML === shown && !scanActive) startTicketScan();
      }, 1500);
    } catch {
      btnEl.disabled = false;
      showScanResult('bad', tr('Verbindingsfout', 'Connection error'), tr('Probeer opnieuw.', 'Please try again.'));
    }
  }

  // Escape sluit het bovenste venster. Keuzevensters (terugbetalen bij
  // annuleren, bevestigen) hebben hun eigen afhandeling.
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const open = [...document.querySelectorAll('.modal-overlay.open')]
      .filter(m => !['refund-modal', 'confirm-modal'].includes(m.id));
    if (open.length) open[open.length - 1].classList.remove('open');
  });

  // ─── Personeelsrooster (routes/roster.js) ─────────────────────────────────
  const RO_DAYS = ['ma', 'di', 'wo', 'do', 'vr', 'za', 'zo'];
  const RO_DAYS_LONG = ['Maandag', 'Dinsdag', 'Woensdag', 'Donderdag', 'Vrijdag', 'Zaterdag', 'Zondag'];
  const RO_ROLES = { eigenaar: 'Eigenaar', werknemer: 'Werknemer', vrijwilliger: 'Vrijwilliger' };
  let ro = null;            // overzicht komende weken (people, template, weeks)
  let roSel = null;         // geselecteerde week (maandag)
  let roArchive = false;    // zijbalk toont archief
  let roTemplate = [];      // standaardrooster dat bewerkt wordt
  let roExtra = [];         // vaste uren naast de vloer die bewerkt worden

  const roAdd = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const roIsoWeek = d => {
    const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + 3 - ((x.getUTCDay() + 6) % 7));
    const y = new Date(Date.UTC(x.getUTCFullYear(), 0, 4));
    return 1 + Math.round(((x - y) / 86400000 - 3 + ((y.getUTCDay() + 6) % 7)) / 7);
  };
  const roShort = d => new Date(d + 'T12:00:00Z').toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const roMin = (a, b) => { const [h1, m1] = a.split(':').map(Number), [h2, m2] = b.split(':').map(Number); let m = h2 * 60 + m2 - h1 * 60 - m1; if (m <= 0) m += 1440; return m; };
  const roHours = m => String(Math.round(m / 6) / 10).replace('.', ',') + 'u';
  const roPerson = id => (ro && ro.people.find(p => p.id === id)) || { name: '?', color: '#999' };
  const roOwners = () => ro.people.filter(p => p.role === 'eigenaar' && p.is_active);

  async function loadRoster() {
    try { ro = await apiOk('/roster/overview?weeks=13'); } catch (e) {
      document.getElementById('ro-weeks').innerHTML = `<p style="color:#C62828;padding:16px;">${escapeHtml(e.message)}</p>`;
      return;
    }
    if (!roSel) roSel = ro.this_week;
    roTemplate = ro.template.map(t => ({ ...t }));
    roExtra = (ro.extra || []).map(e => ({ ...e }));
    await roRenderSide();
    await roShowWeek(roSel);
    roRenderTemplate();
    roRenderPeople();
    roRenderAbsences();
    roRenderExtra();
    roLoadHours();
  }

  // Afwezigheid die (deels) in een week valt
  const roAbsIn = (from, to) => (ro.absences || []).filter(a => a.end_date >= from && a.start_date <= to);
  const roAbsent = (personId, d) => (ro.absences || []).some(a => a.person_id === personId && d >= a.start_date && d <= a.end_date);
  function roAbsenceHtml(week, small) {
    const list = roAbsIn(week, roAdd(week, 6));
    if (!list.length) return '';
    return list.map(a => {
      const p = roPerson(a.person_id), c = a.cover_person_id ? roPerson(a.cover_person_id) : null;
      return small
        ? `<div style="font-size:11px;color:#C62828;margin-top:4px;">${escapeHtml(p.name)} afwezig ${roShort(a.start_date)}${a.end_date !== a.start_date ? ' - ' + roShort(a.end_date) : ''}</div>`
        : `<div style="font-size:12px;color:#C62828;margin-bottom:4px;">✈ ${escapeHtml(p.name)} afwezig ${roShort(a.start_date)}${a.end_date !== a.start_date ? ' t/m ' + roShort(a.end_date) : ''}${c ? ` · ${escapeHtml(c.name)} neemt over` : ''}${a.note ? ' · ' + escapeHtml(a.note) : ''}</div>`;
    }).join('');
  }

  async function roRenderSide() {
    const el = document.getElementById('ro-weeks');
    document.getElementById('ro-side-title').textContent = roArchive ? 'Archief' : 'Komende 13 weken';
    document.getElementById('ro-archive-toggle').textContent = roArchive ? 'Komende weken' : 'Archief';
    let rows;
    if (roArchive) {
      let arch;
      try { arch = await apiOk('/roster/archive'); } catch (e) { el.innerHTML = `<p style="color:#C62828;padding:16px;">${escapeHtml(e.message)}</p>`; return; }
      if (!arch.length) { el.innerHTML = '<p style="color:var(--muted);padding:16px;font-size:13px;">Nog geen weken in het archief.</p>'; return; }
      rows = arch.map(w => ({ week_start: w.week_start, away_person_id: w.away_person_id, info: `${w.shifts} diensten` }));
    } else {
      rows = ro.weeks.map(w => ({ week_start: w.week_start, away_person_id: w.away_person_id,
        info: roHours(w.shifts.reduce((m, s) => m + roMin(s.start_time, s.end_time), 0)) }));
    }
    el.innerHTML = rows.map(w => {
      return `<div class="ro-wk ${w.week_start === roSel ? 'is-sel' : ''}" data-ro-week="${w.week_start}">
        <div class="ro-wk__title">Week ${roIsoWeek(w.week_start)} <span>${roShort(w.week_start)} - ${roShort(roAdd(w.week_start, 6))} · ${w.info}</span></div>
        ${roAbsenceHtml(w.week_start, true)}
      </div>`;
    }).join('');
    el.querySelectorAll('[data-ro-week]').forEach(r => r.onclick = () => { roSel = r.dataset.roWeek; roShowWeek(roSel); roRenderSide(); });
  }

  async function roShowWeek(week) {
    let w = ro.weeks.find(x => x.week_start === week);
    if (!w) {
      try { w = (await apiOk('/roster/overview?weeks=1&from=' + week)).weeks[0]; } catch (e) { alert(e.message); return; }
    }
    const past = week < ro.this_week;
    document.getElementById('ro-week-title').textContent = `Week ${roIsoWeek(week)} · ${roShort(week)} - ${roShort(roAdd(week, 6))}${past ? ' (archief)' : ''}`;
    // Week uit het verleden die nooit is aangemaakt: met één klik vastleggen
    // vanuit het standaardrooster, zodat hij in het archief en de urenteller komt
    if (past && !w.exists) {
      document.getElementById('ro-away-bar').innerHTML = `<div style="background:#FFF4E3;border:1px solid #F2C299;border-radius:10px;padding:10px 14px;font-size:13px;color:var(--brown);display:flex;gap:12px;align-items:center;flex-wrap:wrap;">
        Deze week staat nog niet in het archief.
        <button class="btn btn--primary btn--sm" id="ro-create-past">Vastleggen vanuit standaardrooster</button></div>`;
      document.getElementById('ro-create-past').onclick = async () => {
        try { await apiOk('/roster/weeks/' + week + '/reset', { method: 'POST' }); } catch (e) { alert(e.message); return; }
        roSel = week;
        loadRoster();
      };
    } else {
      document.getElementById('ro-away-bar').innerHTML = roAbsenceHtml(week, false);
    }
    document.getElementById('ro-week').innerHTML = RO_DAYS.map((d, i) => {
      const date = roAdd(week, i);
      const shifts = w.shifts.filter(s => s.date === date);
      return `<div class="ro-day ${date === ro.today ? 'is-today' : ''}">
        <div class="ro-day__head">${d} <span>${roShort(date)}</span></div>
        ${shifts.map(s => {
          const p = roPerson(s.person_id);
          const took = s.original_person_id && s.original_person_id !== s.person_id ? ` · voor ${escapeHtml(roPerson(s.original_person_id).name)}` : '';
          return `<div class="ro-shift" data-ro-shift="${s.id}" style="background:${escapeHtml(p.color)}">
            <strong>${escapeHtml(p.name)}</strong> ${s.start_time}-${s.end_time}
            <small>${roHours(roMin(s.start_time, s.end_time))}${took}${s.note ? ' · ' + escapeHtml(s.note) : ''}</small></div>`;
        }).join('')}
        <button class="ro-add" data-ro-add="${date}">+ dienst</button>
      </div>`;
    }).join('');
    // Totaal per persoon deze week
    const per = {};
    w.shifts.forEach(s => { per[s.person_id] = (per[s.person_id] || 0) + roMin(s.start_time, s.end_time); });
    // Vaste uren naast de vloer erbij (niet in een vakantieweek)
    const extraBy = {};
    (ro.extra || []).forEach(e => {
      // Op afwezige dagen geldt het aantal "tijdens afwezigheid" (standaard 0)
      const present = RO_DAYS.filter((_, i) => !roAbsent(e.person_id, roAdd(week, i))).length;
      const h = (e.hours_per_week * present + (e.hours_when_absent || 0) * (7 - present)) / 7;
      if (!h) return;
      (extraBy[e.person_id] = extraBy[e.person_id] || []).push({ ...e, hours_per_week: h });
      if (!(e.person_id in per)) per[e.person_id] = 0;
    });
    document.getElementById('ro-week-totals').innerHTML = Object.keys(per).length
      ? Object.entries(per).map(([id, m]) => {
          const p = roPerson(+id);
          const ex = extraBy[id] || [];
          const exMin = ex.reduce((a, e) => a + e.hours_per_week * 60, 0);
          return `<span><span class="ro-dot" style="background:${escapeHtml(p.color)}"></span>${escapeHtml(p.name)} <strong>${roHours(m + exMin)}</strong>`
            + (ex.length ? ` <small style="color:var(--muted)">(vloer ${roHours(m)}${ex.map(e => ' + ' + escapeHtml(e.label.toLowerCase()) + ' ' + roHours(e.hours_per_week * 60)).join('')})</small>` : '') + '</span>';
        }).join('')
      : '<span style="color:var(--muted)">Nog geen diensten deze week.</span>';
    document.querySelectorAll('[data-ro-shift]').forEach(el => el.onclick = () => roOpenShift(w.shifts.find(s => s.id === +el.dataset.roShift)));
    document.querySelectorAll('[data-ro-add]').forEach(el => el.onclick = () => roOpenShift({ date: el.dataset.roAdd }));
  }

  function roOpenShift(s) {
    document.getElementById('ro-shift-title').textContent = s.id ? 'Dienst aanpassen' : 'Dienst toevoegen';
    document.getElementById('ro-shift-id').value = s.id || '';
    document.getElementById('ro-shift-person').innerHTML = ro.people.filter(p => p.is_active || p.id === s.person_id)
      .map(p => `<option value="${p.id}" ${p.id === s.person_id ? 'selected' : ''}>${escapeHtml(p.name)} (${RO_ROLES[p.role] || p.role})</option>`).join('');
    document.getElementById('ro-shift-date').value = s.date;
    document.getElementById('ro-shift-start').value = s.start_time || '';
    document.getElementById('ro-shift-end').value = s.end_time || '';
    document.getElementById('ro-shift-note').value = s.note || '';
    document.getElementById('ro-shift-error').textContent = '';
    document.getElementById('ro-shift-delete').style.display = s.id ? '' : 'none';
    document.getElementById('ro-shift-modal').classList.add('open');
  }

  document.getElementById('ro-shift-cancel').onclick = () => document.getElementById('ro-shift-modal').classList.remove('open');
  document.getElementById('ro-shift-save').onclick = async () => {
    const id = document.getElementById('ro-shift-id').value;
    const body = {
      person_id: +document.getElementById('ro-shift-person').value,
      date: document.getElementById('ro-shift-date').value,
      start_time: document.getElementById('ro-shift-start').value,
      end_time: document.getElementById('ro-shift-end').value,
      note: document.getElementById('ro-shift-note').value,
    };
    try {
      await apiOk(id ? '/roster/shifts/' + id : '/roster/shifts', { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) });
    } catch (e) { document.getElementById('ro-shift-error').textContent = e.message; return; }
    document.getElementById('ro-shift-modal').classList.remove('open');
    loadRoster();
  };
  document.getElementById('ro-shift-delete').onclick = async () => {
    const id = document.getElementById('ro-shift-id').value;
    if (!id || !confirm('Deze dienst verwijderen?')) return;
    try { await apiOk('/roster/shifts/' + id, { method: 'DELETE' }); } catch (e) { document.getElementById('ro-shift-error').textContent = e.message; return; }
    document.getElementById('ro-shift-modal').classList.remove('open');
    loadRoster();
  };

  document.getElementById('ro-archive-toggle').onclick = () => { roArchive = !roArchive; roRenderSide(); };
  document.getElementById('ro-prev').onclick = () => { roSel = roAdd(roSel, -7); roShowWeek(roSel); roRenderSide(); };
  document.getElementById('ro-next').onclick = () => { roSel = roAdd(roSel, 7); roShowWeek(roSel); roRenderSide(); };
  document.getElementById('ro-today').onclick = () => { roSel = ro.this_week; roArchive = false; roShowWeek(roSel); roRenderSide(); };
  document.getElementById('ro-reset').onclick = async () => {
    if (!confirm('De standaarddiensten van deze week opnieuw vanuit het standaardrooster zetten? Aanpassingen aan standaarddiensten in deze week gaan verloren; losse, toegevoegde diensten blijven staan.')) return;
    try { await apiOk('/roster/weeks/' + roSel + '/reset', { method: 'POST' }); } catch (e) { alert(e.message); return; }
    loadRoster();
  };

  // ── Standaardrooster ──
  function roRenderTemplate() {
    const el = document.getElementById('ro-template');
    const active = ro.people.filter(p => p.is_active);
    el.innerHTML = RO_DAYS_LONG.map((name, i) => {
      const wd = i + 1;
      const rows = roTemplate.map((t, idx) => ({ t, idx })).filter(x => x.t.weekday === wd);
      return `<div class="ro-tpl-day">
        <div>${name} <button class="btn btn--outline btn--sm" data-ro-tpl-add="${wd}" style="padding:2px 10px;font-size:11px;">+ dienst</button></div>
        ${rows.map(({ t, idx }) => `<div class="ro-tpl-row">
          <select data-ro-tpl="${idx}" data-f="person_id">${active.map(p => `<option value="${p.id}" ${p.id === t.person_id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select>
          <input type="time" data-ro-tpl="${idx}" data-f="start_time" value="${escapeHtml(t.start_time || '')}">
          <span>-</span>
          <input type="time" data-ro-tpl="${idx}" data-f="end_time" value="${escapeHtml(t.end_time || '')}">
          <input type="text" data-ro-tpl="${idx}" data-f="note" value="${escapeHtml(t.note || '')}" placeholder="notitie" style="width:120px;">
          <button class="ro-x" data-ro-tpl-del="${idx}" title="Weghalen">×</button>
        </div>`).join('') || '<div style="font-size:12px;color:var(--muted);">Geen diensten</div>'}
      </div>`;
    }).join('');
    el.querySelectorAll('[data-ro-tpl]').forEach(inp => inp.onchange = () => {
      const t = roTemplate[+inp.dataset.roTpl];
      t[inp.dataset.f] = inp.dataset.f === 'person_id' ? +inp.value : inp.value;
    });
    el.querySelectorAll('[data-ro-tpl-add]').forEach(b => b.onclick = () => {
      const first = active[0];
      if (!first) { alert('Voeg eerst iemand toe bij Mensen.'); return; }
      roTemplate.push({ person_id: first.id, weekday: +b.dataset.roTplAdd, start_time: '', end_time: '', note: '' });
      roRenderTemplate();
    });
    el.querySelectorAll('[data-ro-tpl-del]').forEach(b => b.onclick = () => { roTemplate.splice(+b.dataset.roTplDel, 1); roRenderTemplate(); });
  }

  document.getElementById('ro-tpl-save').onclick = async () => {
    const apply = document.getElementById('ro-tpl-apply').checked;
    const entries = roTemplate.map(t => ({ person_id: t.person_id, weekday: t.weekday, start_time: t.start_time, end_time: t.end_time, note: t.note || '' }));
    try {
      const r = await apiOk('/roster/template', { method: 'PUT', body: JSON.stringify({ entries, apply_from: apply ? ro.this_week : null }) });
      alert('Standaardrooster opgeslagen.' + (apply ? ` Toegepast op ${r.weeks_updated} weken.` : ''));
    } catch (e) { alert('Opslaan mislukt: ' + e.message); return; }
    loadRoster();
  };

  // ── Mensen ──
  function roRenderPeople() {
    const el = document.getElementById('ro-people');
    el.innerHTML = ro.people.map(p => `<div class="ro-person-row" style="${p.is_active ? '' : 'opacity:.5'}">
      <input type="color" data-ro-p="${p.id}" data-f="color" value="${escapeHtml(p.color)}" style="width:36px;padding:0;height:30px;">
      <input type="text" data-ro-p="${p.id}" data-f="name" value="${escapeHtml(p.name)}" style="flex:1;min-width:100px;">
      <select data-ro-p="${p.id}" data-f="role">${Object.entries(RO_ROLES).map(([k, v]) => `<option value="${k}" ${p.role === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <label style="font-size:12px;display:flex;gap:4px;align-items:center;"><input type="checkbox" data-ro-p="${p.id}" data-f="is_active" ${p.is_active ? 'checked' : ''}> actief</label>
    </div>`).join('') + '<div style="font-size:12px;color:var(--muted);margin-top:8px;">Wijzigingen worden direct opgeslagen. Iemand die niet meer werkt zet je op niet-actief; de uren blijven bewaard.</div>';
    el.querySelectorAll('[data-ro-p]').forEach(inp => inp.onchange = async () => {
      const p = ro.people.find(x => x.id === +inp.dataset.roP);
      const upd = { ...p, [inp.dataset.f]: inp.type === 'checkbox' ? inp.checked : inp.value };
      try { await apiOk('/roster/people/' + p.id, { method: 'PUT', body: JSON.stringify(upd) }); } catch (e) { alert(e.message); }
      loadRoster();
    });
  }

  document.getElementById('ro-person-add').onclick = async () => {
    const name = prompt('Naam van de nieuwe persoon:');
    if (!name || !name.trim()) return;
    const vrijwilliger = confirm('Is ' + name.trim() + ' een vrijwilliger?\n\nOK = vrijwilliger, Annuleren = werknemer');
    const colors = ['#2E7D32', '#1565C0', '#6A1B9A', '#00838F', '#B26A00', '#AD1457', '#4E342E'];
    try {
      await apiOk('/roster/people', { method: 'POST', body: JSON.stringify({ name: name.trim(), role: vrijwilliger ? 'vrijwilliger' : 'werknemer', color: colors[ro.people.length % colors.length], sort_order: ro.people.length + 1 }) });
    } catch (e) { alert(e.message); return; }
    loadRoster();
  };

  // ── Afwezigheid ──
  function roRenderAbsences() {
    const active = ro.people.filter(p => p.is_active);
    const opts = (sel, withDefault) => (withDefault ? '<option value="">Andere eigenaar (standaard)</option>' : '') +
      active.map(p => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${escapeHtml(p.name)} (${RO_ROLES[p.role] || p.role})</option>`).join('');
    // Keuzelijsten verversen (nieuwe mensen), huidige keuze bewaren
    const personSel = document.getElementById('ro-abs-person'), coverSel = document.getElementById('ro-abs-cover');
    const keepP = +personSel.value || null, keepC = +coverSel.value || null;
    personSel.innerHTML = opts(keepP, false);
    coverSel.innerHTML = opts(keepC, true);
    const el = document.getElementById('ro-absences');
    const list = ro.absences || [];
    if (!list.length) { el.innerHTML = '<div style="font-size:13px;color:var(--muted);">Nog geen afwezigheid ingepland.</div>'; return; }
    el.innerHTML = `<table class="ins-table"><thead><tr><th>Wie</th><th>Van</th><th>T/m</th><th>Neemt over</th><th>Notitie</th><th></th></tr></thead><tbody>${
      list.map(a => `<tr style="${a.end_date < ro.today ? 'opacity:.55' : ''}">
        <td><span class="ro-dot" style="background:${escapeHtml(roPerson(a.person_id).color)}"></span>${escapeHtml(roPerson(a.person_id).name)}</td>
        <td>${formatDate(a.start_date)}</td><td>${formatDate(a.end_date)}</td>
        <td><select data-ro-abs-cover="${a.id}" style="padding:4px 6px;border:1px solid var(--border);border-radius:6px;font:inherit;font-size:13px;">${active.map(p => `<option value="${p.id}" ${p.id === a.cover_person_id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select></td>
        <td>${escapeHtml(a.note || '')}</td>
        <td class="num"><button class="ro-x" data-ro-abs-del="${a.id}" title="Verwijderen">×</button></td></tr>`).join('')
    }</tbody></table>`;
    el.querySelectorAll('[data-ro-abs-cover]').forEach(sel => sel.onchange = async () => {
      const a = list.find(x => x.id === +sel.dataset.roAbsCover);
      try { await apiOk('/roster/absences/' + a.id, { method: 'PUT', body: JSON.stringify({ ...a, cover_person_id: +sel.value }) }); } catch (e) { alert(e.message); }
      loadRoster();
    });
    el.querySelectorAll('[data-ro-abs-del]').forEach(b => b.onclick = async () => {
      if (!confirm('Deze afwezigheid verwijderen? De diensten gaan terug naar de oorspronkelijke persoon.')) return;
      try { await apiOk('/roster/absences/' + b.dataset.roAbsDel, { method: 'DELETE' }); } catch (e) { alert(e.message); }
      loadRoster();
    });
  }

  document.getElementById('ro-abs-from').addEventListener('change', e => {
    const to = document.getElementById('ro-abs-to');
    if (!to.value || to.value < e.target.value) to.value = e.target.value;
  });
  document.getElementById('ro-abs-add').onclick = async () => {
    const body = {
      person_id: +document.getElementById('ro-abs-person').value,
      start_date: document.getElementById('ro-abs-from').value,
      end_date: document.getElementById('ro-abs-to').value,
      cover_person_id: document.getElementById('ro-abs-cover').value,
      note: document.getElementById('ro-abs-note').value,
    };
    try { await apiOk('/roster/absences', { method: 'POST', body: JSON.stringify(body) }); } catch (e) { alert(e.message); return; }
    ['ro-abs-from', 'ro-abs-to', 'ro-abs-note'].forEach(id => { document.getElementById(id).value = ''; });
    loadRoster();
  };

  // ── Vaste uren naast de vloer ──
  function roRenderExtra() {
    const el = document.getElementById('ro-extra');
    const active = ro.people.filter(p => p.is_active);
    el.innerHTML = roExtra.map((e, i) => `<div class="ro-tpl-row">
      <select data-ro-ex="${i}" data-f="person_id">${active.map(p => `<option value="${p.id}" ${p.id === e.person_id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select>
      <input type="text" data-ro-ex="${i}" data-f="label" value="${escapeHtml(e.label || '')}" placeholder="bijv. Marketing" style="flex:1;min-width:110px;">
      <input type="number" data-ro-ex="${i}" data-f="hours_per_week" value="${e.hours_per_week ?? ''}" min="0" max="80" step="0.5" style="width:70px;"> <span style="font-size:12px;color:var(--muted);">u/week</span>
      <input type="number" data-ro-ex="${i}" data-f="hours_when_absent" value="${e.hours_when_absent || ''}" min="0" max="80" step="0.5" placeholder="0" style="width:60px;" title="Uren per week tijdens afwezigheid"> <span style="font-size:12px;color:var(--muted);">tijdens afwezigheid</span>
      <button class="ro-x" data-ro-ex-del="${i}" title="Weghalen">×</button>
    </div>`).join('') + `<button class="btn btn--outline btn--sm" id="ro-extra-add" style="margin-top:4px;">+ regel</button>`;
    el.querySelectorAll('[data-ro-ex]').forEach(inp => inp.onchange = () => {
      const e = roExtra[+inp.dataset.roEx];
      e[inp.dataset.f] = inp.dataset.f === 'person_id' ? +inp.value : inp.value;
    });
    el.querySelectorAll('[data-ro-ex-del]').forEach(b => b.onclick = () => { roExtra.splice(+b.dataset.roExDel, 1); roRenderExtra(); });
    document.getElementById('ro-extra-add').onclick = () => {
      if (!active[0]) return;
      roExtra.push({ person_id: active[0].id, label: '', hours_per_week: '', hours_when_absent: '' });
      roRenderExtra();
    };
  }

  document.getElementById('ro-extra-save').onclick = async () => {
    try {
      await apiOk('/roster/extra', { method: 'PUT', body: JSON.stringify({ entries: roExtra.map(e => ({ person_id: e.person_id, label: e.label, hours_per_week: e.hours_per_week, hours_when_absent: e.hours_when_absent })) }) });
    } catch (e) { alert('Opslaan mislukt: ' + e.message); return; }
    loadRoster();
  };

  // ── Urenteller ──
  async function roLoadHours() {
    const el = document.getElementById('ro-hours');
    const from = document.getElementById('ro-hours-from').value, to = document.getElementById('ro-hours-to').value;
    let d;
    try { d = await apiOk('/roster/hours' + (from && to ? `?from=${from}&to=${to}` : '')); } catch (e) { el.innerHTML = `<p style="color:#C62828">${escapeHtml(e.message)}</p>`; return; }
    const custom = !!d.ranges.custom;
    const fmtH = h => String(h).replace('.', ',');
    const groups = ['eigenaar', 'werknemer', 'vrijwilliger'];
    el.innerHTML = `<table class="ins-table" style="min-width:560px;"><thead><tr><th>Naam</th><th>Rol</th>
      <th class="num">Deze week</th><th class="num">Deze maand</th><th class="num">Vorige maand</th><th class="num">Dit jaar</th>
      ${custom ? `<th class="num">${roShort(d.ranges.custom[0])} - ${roShort(d.ranges.custom[1])}</th>` : ''}</tr></thead><tbody>${
      d.people.sort((a, b) => groups.indexOf(a.role) - groups.indexOf(b.role)).map(p => `<tr style="${p.is_active ? '' : 'opacity:.5'}">
        <td><span class="ro-dot" style="background:${escapeHtml(p.color)}"></span>${escapeHtml(p.name)}</td><td>${RO_ROLES[p.role] || p.role}</td>
        ${['week', 'month', 'prev_month', 'year'].concat(custom ? ['custom'] : []).map(k => `<td class="num">${k === 'year' || k === 'custom' ? `<strong>${fmtH(p.hours[k])}</strong>` : fmtH(p.hours[k])}${p.other[k] > 0 ? `<div style="font-size:11px;color:var(--muted);font-weight:400;">vloer ${fmtH(p.floor[k])} · overig ${fmtH(p.other[k])}</div>` : ''}</td>`).join('')}
        </tr>`).join('')
    }</tbody></table><div class="ins-note">Geroosterde uren volgens het personeelsrooster (deze week en maand inclusief wat nog gepland staat). "Overig" zijn de vaste uren naast de vloer.</div>`;
  }
  document.getElementById('ro-hours-go').onclick = roLoadHours;

  // ─── Uitgelicht (specials-slider + infopagina's) ──────────────────────────
  const HL_FIELDS = ['title_nl', 'title_en', 'label_nl', 'label_en', 'teaser_nl', 'teaser_en', 'body_nl', 'body_en',
    'cta_label_nl', 'cta_label_en', 'cta_url', 'slug'];
  let hlItems = [];
  let hlPhoto;   // undefined = ongewijzigd, null = weghalen, string = nieuwe foto (data-URL)
  let hlBodyPhoto; // idem, voor de foto naast de uitleg

  const hlImageUrl = h => h.has_image ? `/api/highlights/${h.id}/image?v=${h.image_version || 0}` : (h.image_path || '');

  async function loadHighlights() {
    const el = document.getElementById('hl-list');
    el.innerHTML = '<div class="loading">Laden…</div>';
    try { hlItems = await apiOk('/highlights'); } catch (e) {
      el.innerHTML = `<p style="color:#C62828">${escapeHtml(e.message)}</p>`;
      return;
    }
    if (!hlItems.length) { el.innerHTML = '<p style="color:var(--muted);padding:16px 0;">Nog geen items. Klik op "+ Nieuw item".</p>'; return; }
    el.innerHTML = hlItems.map((h, i) => `
      <div class="hl-row">
        <div class="hl-thumb" style="background-image:url('${escapeHtml(hlImageUrl(h))}')"></div>
        <div style="min-width:0;">
          <div style="font-weight:700;color:var(--brown);">${escapeHtml(h.title_nl)}${h.label_nl ? ` <span style="font-weight:600;font-size:11px;color:#B23A0F;">${escapeHtml(h.label_nl)}</span>` : ''}
            ${h.is_active ? '' : '<span style="font-size:11px;background:#eee;color:#666;border-radius:100px;padding:2px 8px;margin-left:4px;">Verborgen</span>'}</div>
          <div style="font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(h.teaser_nl || '')}</div>
          <a href="/special/${encodeURIComponent(h.slug)}" target="_blank" style="font-size:12px;color:var(--terra);">/special/${escapeHtml(h.slug)}</a>
        </div>
        <div class="hl-actions" style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
          <button class="btn btn--outline btn--sm" data-hl-move="${i}" data-dir="-1" ${i === 0 ? 'disabled' : ''} title="Omhoog">↑</button>
          <button class="btn btn--outline btn--sm" data-hl-move="${i}" data-dir="1" ${i === hlItems.length - 1 ? 'disabled' : ''} title="Omlaag">↓</button>
          <button class="btn btn--outline btn--sm" data-hl-toggle="${i}">${h.is_active ? 'Verbergen' : 'Tonen'}</button>
          <button class="btn btn--outline btn--sm" data-hl-edit="${i}">Bewerken</button>
          <button class="btn btn--outline btn--sm" data-hl-delete="${i}" style="color:#C62828;border-color:#C62828;">Verwijderen</button>
        </div>
      </div>`).join('');
    el.querySelectorAll('[data-hl-edit]').forEach(b => b.onclick = () => openHlModal(hlItems[+b.dataset.hlEdit]));
    el.querySelectorAll('[data-hl-toggle]').forEach(b => b.onclick = async () => {
      const h = hlItems[+b.dataset.hlToggle];
      await hlPut(h, { is_active: !h.is_active });
    });
    el.querySelectorAll('[data-hl-move]').forEach(b => b.onclick = async () => {
      const i = +b.dataset.hlMove, j = i + (+b.dataset.dir);
      const order = hlItems.slice();
      [order[i], order[j]] = [order[j], order[i]];
      // Nieuwe volgorde opslaan als 10, 20, 30... zodat later tussenvoegen kan
      try {
        for (let k = 0; k < order.length; k++)
          if (order[k].sort_order !== (k + 1) * 10) await apiOk('/highlights/' + order[k].id, { method: 'PUT', body: JSON.stringify({ ...hlBody(order[k]), sort_order: (k + 1) * 10 }) });
      } catch (e) { alert('Volgorde opslaan mislukt: ' + e.message); }
      loadHighlights();
    });
    el.querySelectorAll('[data-hl-delete]').forEach(b => b.onclick = async () => {
      const h = hlItems[+b.dataset.hlDelete];
      if (!confirm(`"${h.title_nl}" verwijderen? De infopagina /special/${h.slug} verdwijnt dan ook.`)) return;
      try { await apiOk('/highlights/' + h.id, { method: 'DELETE' }); } catch (e) { alert('Verwijderen mislukt: ' + e.message); }
      loadHighlights();
    });
  }

  function hlBody(h) {
    const out = {};
    HL_FIELDS.forEach(k => { out[k] = h[k] || ''; });
    out.image_path = h.image_path || '';
    out.sort_order = h.sort_order || 0;
    out.is_active = !!h.is_active;
    return out;
  }

  async function hlPut(h, changes) {
    try { await apiOk('/highlights/' + h.id, { method: 'PUT', body: JSON.stringify({ ...hlBody(h), ...changes }) }); }
    catch (e) { alert('Opslaan mislukt: ' + e.message); }
    loadHighlights();
  }

  function hlSetPreview(url, id = 'hl-photo-preview') {
    const p = document.getElementById(id);
    p.style.backgroundImage = url ? `url('${url}')` : '';
    p.textContent = url ? '' : 'Geen foto';
  }

  function openHlModal(h) {
    h = h || { is_active: true, sort_order: (hlItems.length + 1) * 10 };
    document.getElementById('hl-modal-title').textContent = h.id ? 'Item bewerken' : 'Nieuw item';
    document.getElementById('hl-id').value = h.id || '';
    HL_FIELDS.forEach(k => { document.getElementById('hl-' + k).value = h[k] || ''; });
    document.getElementById('hl-active').checked = h.is_active !== false;
    document.getElementById('hl-error').textContent = '';
    document.getElementById('hl-photo').value = '';
    hlPhoto = undefined;
    hlBodyPhoto = undefined;
    document.getElementById('hl-bphoto').value = '';
    hlSetPreview(h.id && h.has_body_image ? `/api/highlights/${h.id}/image?kind=body&v=${h.body_image_version || 0}` : '', 'hl-bphoto-preview');
    document.getElementById('hl-modal').dataset.imagePath = h.image_path || '';
    document.getElementById('hl-modal').dataset.sortOrder = h.sort_order || 0;
    hlSetPreview(h.id ? hlImageUrl(h) : '');
    document.getElementById('hl-modal').classList.add('open');
  }

  // Foto in de browser verkleinen (max 1600px breed, JPEG): snelle pagina en
  // klein genoeg om in de database te bewaren
  function hlResize(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, 1600 / img.width);
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(img.src);
        resolve(c.toDataURL('image/jpeg', 0.84));
      };
      img.onerror = () => reject(new Error('Deze foto kan niet worden gelezen.'));
      img.src = URL.createObjectURL(file);
    });
  }

  document.getElementById('hl-new').addEventListener('click', () => openHlModal(null));
  document.getElementById('hl-cancel').addEventListener('click', () => document.getElementById('hl-modal').classList.remove('open'));
  document.getElementById('hl-photo').addEventListener('change', async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try { hlPhoto = await hlResize(file); hlSetPreview(hlPhoto); }
    catch (err) { document.getElementById('hl-error').textContent = err.message; }
  });
  document.getElementById('hl-bphoto').addEventListener('change', async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try { hlBodyPhoto = await hlResize(file); hlSetPreview(hlBodyPhoto, 'hl-bphoto-preview'); }
    catch (err) { document.getElementById('hl-error').textContent = err.message; }
  });
  document.getElementById('hl-bphoto-remove').addEventListener('click', () => {
    hlBodyPhoto = null;
    hlSetPreview('', 'hl-bphoto-preview');
  });
  document.getElementById('hl-photo-remove').addEventListener('click', () => {
    hlPhoto = null;
    document.getElementById('hl-modal').dataset.imagePath = '';
    hlSetPreview('');
  });
  document.getElementById('hl-save').addEventListener('click', async () => {
    const modal = document.getElementById('hl-modal');
    const id = document.getElementById('hl-id').value;
    const body = {};
    HL_FIELDS.forEach(k => { body[k] = document.getElementById('hl-' + k).value; });
    body.is_active = document.getElementById('hl-active').checked;
    body.image_path = modal.dataset.imagePath || '';
    body.sort_order = +modal.dataset.sortOrder || 0;
    if (hlPhoto !== undefined) body.image = hlPhoto;
    if (hlBodyPhoto !== undefined) body.body_image = hlBodyPhoto;
    if (hlPhoto) body.image_path = '';
    const btn = document.getElementById('hl-save');
    btn.disabled = true;
    try {
      await apiOk(id ? '/highlights/' + id : '/highlights', { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) });
      modal.classList.remove('open');
      loadHighlights();
    } catch (e) {
      document.getElementById('hl-error').textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  // ─── Init ─────────────────────────────────────────────────────────────────
  if (adminToken) {
    showApp();
    if (isAdminUser) refreshUnreadBadge();
  }

})();
