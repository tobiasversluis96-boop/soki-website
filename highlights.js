/* ============================================
   SOKI - Uitgelicht
   - [data-highlights-slider]: slider met kaarten (data-exclude="<slug>" om
     het huidige item over te slaan op een infopagina)
   - #special-detail: infopagina /special/<slug>
   Inhoud komt uit /api/highlights (beheer: admin panel > Uitgelicht).
   Taal volgt SOKI_LANG uit main.js.
   ============================================ */
(function () {
  'use strict';

  var UI = {
    en: { eyebrow: 'Highlights', title: 'Something special', lead: 'Beyond our regular sessions: these are the things we love to share.', more: 'More info', back: 'Back to home', notFound: 'This page could not be found.', empty: 'Nothing to show yet.', prev: 'Previous', next: 'Next', otherTitle: 'More at SOKI' },
    nl: { eyebrow: 'Uitgelicht', title: 'Iets bijzonders', lead: 'Naast onze vaste sessies: dit willen we je graag laten zien.', more: 'Meer info', back: 'Terug naar home', notFound: 'Deze pagina bestaat niet (meer).', empty: 'Nog niets om te tonen.', prev: 'Vorige', next: 'Volgende', otherTitle: 'Meer bij SOKI' },
  };
  function lang() { return (window.SOKI_LANG === 'nl') ? 'nl' : 'en'; }
  function ui(k) { return UI[lang()][k]; }
  function pick(item, field) { return item[field + '_' + lang()] || item[field + '_nl'] || ''; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // Platte tekst: lege regel = nieuwe alinea, enkele enter = regelafbreking.
  // E-mailadressen worden klikbaar.
  function paragraphs(text) {
    return String(text || '').trim().split(/\n\s*\n/).filter(Boolean)
      .map(function (p) {
        return '<p>' + esc(p).replace(/\n/g, '<br>')
          .replace(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '<a href="mailto:$1">$1</a>') + '</p>';
      }).join('');
  }
  var ARROW = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>';

  // Voorbeeldmodus (testpagina, of ?preview=1): met de admin-login uit dit
  // browservenster ook onzichtbare items tonen. Zonder login gewoon publiek.
  var adminToken = null;
  try { adminToken = localStorage.getItem('soki_admin_token') || sessionStorage.getItem('soki_admin_token'); } catch (e) {}
  var PREVIEW = !!adminToken && (document.body.hasAttribute('data-hl-preview') || /[?&]preview=1/.test(location.search));

  var cache = null;
  function load() {
    if (!cache) {
      var get = function (url, headers) {
        return fetch(url, { headers: headers || {} }).then(function (r) { return r.ok ? r.json() : null; });
      };
      cache = (PREVIEW ? get('/api/highlights?preview=1', { Authorization: 'Bearer ' + adminToken }) : Promise.resolve(null))
        .then(function (list) { return list || get('/api/highlights'); })
        .then(function (list) { return list || []; })
        .catch(function () { return []; });
    }
    return cache;
  }

  // ── Slider ──
  function renderSlider(root, items) {
    var exclude = root.getAttribute('data-exclude');
    var list = items.filter(function (i) { return i.slug !== exclude; });
    var track = root.querySelector('.hl-track');
    var section = root.closest('section');
    if (!list.length) {
      // Niets actief: de hele sectie verbergen in plaats van een lege slider
      if (section && root.hasAttribute('data-hide-empty')) section.style.display = 'none';
      else track.innerHTML = '<p class="hl-empty">' + esc(ui('empty')) + '</p>';
      return;
    }
    if (section) section.style.display = '';
    track.innerHTML = list.map(function (i) {
      var label = pick(i, 'label');
      if (i.is_active === false) label = (label ? label + ' · ' : '') + (lang() === 'nl' ? 'Onzichtbaar' : 'Hidden');
      return '<a class="hl-card" href="/special/' + encodeURIComponent(i.slug) + (PREVIEW ? '?preview=1' : '') + '">' +
        '<div class="hl-card__img">' +
          (i.image ? '<img src="' + esc(i.image) + '" alt="' + esc(pick(i, 'title')) + '" loading="lazy" />' : '') +
          (label ? '<span class="hl-card__label">' + esc(label) + '</span>' : '') +
        '</div>' +
        '<div class="hl-card__body">' +
          '<h3>' + esc(pick(i, 'title')) + '</h3>' +
          '<p>' + esc(pick(i, 'teaser')) + '</p>' +
          '<span class="hl-card__more">' + esc(ui('more')) + ' ' + ARROW + '</span>' +
        '</div>' +
      '</a>';
    }).join('');
    wireSlider(root, list.length);
  }

  function wireSlider(root, count) {
    var track = root.querySelector('.hl-track');
    var prev = root.querySelector('.hl-arrow--prev');
    var next = root.querySelector('.hl-arrow--next');
    var dots = root.querySelector('.hl-dots');
    if (prev) prev.setAttribute('aria-label', ui('prev'));
    if (next) next.setAttribute('aria-label', ui('next'));
    function step() {
      var card = track.querySelector('.hl-card');
      return card ? card.getBoundingClientRect().width + parseFloat(getComputedStyle(track).columnGap || 24) : track.clientWidth;
    }
    if (prev) prev.onclick = function () { track.scrollBy({ left: -step(), behavior: 'smooth' }); };
    if (next) next.onclick = function () { track.scrollBy({ left: step(), behavior: 'smooth' }); };
    if (dots) {
      dots.innerHTML = '';
      for (var i = 0; i < count; i++) {
        var d = document.createElement('button');
        d.className = 'hl-dot';
        d.setAttribute('aria-label', (i + 1) + '/' + count);
        (function (n) { d.onclick = function () { track.scrollTo({ left: n * step(), behavior: 'smooth' }); }; })(i);
        dots.appendChild(d);
      }
    }
    function update() {
      var max = track.scrollWidth - track.clientWidth - 2;
      if (prev) prev.disabled = track.scrollLeft <= 2;
      if (next) next.disabled = track.scrollLeft >= max;
      // Pijlen weg als alles al in beeld past
      var arrows = root.querySelector('.hl-arrows');
      if (arrows) arrows.style.visibility = max <= 0 ? 'hidden' : '';
      if (dots) {
        var idx = Math.round(track.scrollLeft / step());
        Array.prototype.forEach.call(dots.children, function (el, n) { el.classList.toggle('is-active', n === idx); });
        dots.style.visibility = max <= 0 ? 'hidden' : '';
      }
    }
    track.onscroll = update;
    window.addEventListener('resize', update);
    update();
  }

  // ── Infopagina ──
  function renderDetail(root, items) {
    var slug = decodeURIComponent((location.pathname.match(/\/special\/([^/?#]+)/) || [])[1] || '').toLowerCase()
      || new URLSearchParams(location.search).get('s');
    var item = items.filter(function (i) { return i.slug === slug; })[0];
    if (!item) {
      root.innerHTML = '<section class="section" style="padding-top:calc(var(--nav-height,80px) + 4rem)"><div class="container hl-empty">' +
        '<p>' + esc(ui('notFound')) + '</p><a class="btn btn--primary" href="/">' + esc(ui('back')) + '</a></div></section>';
      return;
    }
    document.title = pick(item, 'title') + ' | SOKI Social Sauna Utrecht';
    var cta = pick(item, 'cta_label');
    var external = /^https?:\/\//i.test(item.cta_url || '') && item.cta_url.indexOf(location.host) === -1;
    root.innerHTML =
      '<section class="hl-hero">' +
        (item.image ? '<div class="hl-hero__img"><img src="' + esc(item.image) + '" alt="" /></div>' : '') +
        '<div class="container">' +
          (pick(item, 'label') ? '<span class="eyebrow">' + esc(pick(item, 'label')) + '</span>' : '') +
          '<h1>' + esc(pick(item, 'title')) + '</h1>' +
          (pick(item, 'teaser') ? '<p>' + esc(pick(item, 'teaser')) + '</p>' : '') +
        '</div>' +
      '</section>' +
      // Met een foto bij de uitleg: tekst links, foto rechts (mobiel: foto eronder)
      '<section class="section"><div class="container"><article class="hl-article' + (item.body_image ? ' hl-article--with-image' : '') + '">' +
        '<a class="hl-back" href="/">← ' + esc(ui('back')) + '</a>' +
        '<div class="hl-article__grid"><div class="hl-article__text">' +
          '<div class="hl-article__body">' + paragraphs(pick(item, 'body')) + '</div>' +
          (cta && item.cta_url ? '<div class="hl-article__actions"><a class="btn btn--primary" href="' + esc(item.cta_url) + '"' +
            (external ? ' target="_blank" rel="noopener"' : '') + '>' + esc(cta) + '</a></div>' : '') +
        '</div>' +
        (item.body_image ? '<figure class="hl-article__figure"><img src="' + esc(item.body_image) + '" alt="' + esc(pick(item, 'title')) + '" loading="lazy" /></figure>' : '') +
        '</div>' +
      '</article></div></section>';
    var other = document.querySelector('[data-highlights-slider]');
    if (other) {
      other.setAttribute('data-exclude', item.slug);
      var h = other.closest('section') && other.closest('section').querySelector('[data-hl-i18n="title"]');
      if (h) { h.setAttribute('data-hl-i18n', 'otherTitle'); h.textContent = ui('otherTitle'); }
    }
  }

  function renderAll() {
    // Vaste teksten van de sectie (kop, intro) in de huidige taal
    document.querySelectorAll('[data-hl-i18n]').forEach(function (el) {
      var v = ui(el.getAttribute('data-hl-i18n'));
      if (v) el.textContent = v;
    });
    load().then(function (items) {
      var detail = document.getElementById('special-detail');
      if (detail) renderDetail(detail, items);
      document.querySelectorAll('[data-highlights-slider]').forEach(function (root) { renderSlider(root, items); });
    });
  }

  document.addEventListener('DOMContentLoaded', renderAll);
  // Taal gewisseld (main.js): opnieuw opbouwen in de nieuwe taal
  document.addEventListener('soki:lang-applied', function () { if (document.readyState !== 'loading') renderAll(); });
})();
