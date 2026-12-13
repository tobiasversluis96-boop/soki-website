/**
 * routes/highlights.js
 * Publieke kant van "Uitgelicht": de specials-slider en de losse infopagina
 * (/special/:slug). Beheer staat in routes/admin.js.
 */
const express = require('express');
const { queries } = require('../db/database');

const router = express.Router();

function publicShape(h) {
  const image = h.has_image ? `/api/highlights/${h.id}/image?v=${h.image_version || 0}` : (h.image_path || null);
  return {
    id: h.id, slug: h.slug, image, is_active: h.is_active,
    body_image: h.has_body_image ? `/api/highlights/${h.id}/image?kind=body&v=${h.body_image_version || 0}` : null,
    title_nl: h.title_nl, title_en: h.title_en || h.title_nl,
    label_nl: h.label_nl, label_en: h.label_en || h.label_nl,
    teaser_nl: h.teaser_nl, teaser_en: h.teaser_en || h.teaser_nl,
    body_nl: h.body_nl, body_en: h.body_en || h.body_nl,
    cta_label_nl: h.cta_label_nl, cta_label_en: h.cta_label_en || h.cta_label_nl,
    cta_url: h.cta_url,
  };
}

// ?preview=1 met een admin-token (testpagina): ook onzichtbare items tonen
function previewAuth(req, res, next) {
  if (!req.query.preview) return next();
  return require('./admin').requireAdmin(req, res, next);
}

// GET /api/highlights - actieve items in volgorde
router.get('/', previewAuth, async (req, res) => {
  const rows = await queries.listHighlights({ activeOnly: !req.admin });
  res.set('Cache-Control', req.admin ? 'no-store' : 'public, max-age=60');
  res.json(rows.map(publicShape));
});

// GET /api/highlights/:id/image - geüploade foto (URL bevat versie, dus lang cachen)
router.get('/:id(\\d+)/image', async (req, res) => {
  const img = await queries.getHighlightImage(parseInt(req.params.id, 10), req.query.kind);
  if (!img) return res.status(404).end();
  res.set('Content-Type', img.image_type || 'image/jpeg');
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.send(img.image);
});

// GET /api/highlights/:slug - één actief item voor de infopagina
router.get('/:slug', previewAuth, async (req, res) => {
  const rows = await queries.listHighlights({ activeOnly: !req.admin });
  const h = rows.find(r => r.slug === String(req.params.slug).toLowerCase());
  if (!h) return res.status(404).json({ error: 'Niet gevonden' });
  res.set('Cache-Control', req.admin ? 'no-store' : 'public, max-age=60');
  res.json(publicShape(h));
});

module.exports = router;
