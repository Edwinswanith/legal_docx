// The firm profile (company name + logo for report headers).
//
//   GET  /settings              admin page to change it (/profile redirects)
//   GET  /api/branding          the current profile (any signed-in user)
//   GET  /branding/logo         the current logo image (any signed-in user)
//   PUT  /api/admin/branding    { companyName, logo }  admin only
//        logo: "keep" | "default" (the Bizzzup logo) | "none" | a PNG/JPEG/SVG/WebP data URL (≤ 1 MB;
//              SVG and WebP are stored as PNG)

const path = require('path');
const express = require('express');
const { parseLogoDataUrl } = require('./image');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const LOGO_CHOICES = new Set(['keep', 'default', 'none']);

/** The profile as the pages see it (no image bytes). */
function publicProfile(profile) {
  const version = encodeURIComponent(profile.updatedAt || 'default');
  return {
    companyName: profile.companyName,
    logo: profile.logoKind,
    logoUrl: profile.logo ? `/branding/logo?v=${version}` : null,
    logoSize: profile.logo ? { width: profile.logo.width, height: profile.logo.height } : null,
    updatedBy: profile.updatedBy,
    updatedAt: profile.updatedAt,
  };
}

/**
 * @param {{ branding: { get: Function, update: Function }, auth: { requireUser: Function, requireAdmin: Function }, logger?: Console }} deps
 */
function createBrandingRoutes({ branding, auth, logger = console }) {
  const router = express.Router();

  router.get('/settings', auth.requireAdmin, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'settings.html')));
  router.get('/profile', (_req, res) => res.redirect(301, '/settings'));

  router.get('/api/branding', auth.requireUser, (_req, res) => res.json(publicProfile(branding.get())));

  router.get('/branding/logo', auth.requireUser, (_req, res) => {
    const { logo } = branding.get();
    if (!logo) return res.status(404).send('No logo.');
    res.set('Content-Type', logo.mime);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, max-age=86400');
    return res.send(logo.buffer);
  });

  // ~1 MB of image is ~1.4 MB as base64.
  router.put('/api/admin/branding', auth.requireAdmin, express.json({ limit: '1600kb' }), async (req, res, next) => {
    try {
      const { companyName, logo = 'keep' } = req.body || {};
      let logoChange = logo;
      if (!LOGO_CHOICES.has(logo)) {
        const parsed = await parseLogoDataUrl(logo);
        if (!parsed.ok) return res.status(400).json({ error: parsed.error });
        logoChange = parsed.image;
      }
      const result = await branding.update({ companyName, logo: logoChange }, req.user.username);
      if (!result.ok) return res.status(400).json({ error: result.error });
      return res.json(publicProfile(result.profile));
    } catch (err) {
      logger.error('[branding]', err);
      return next(err);
    }
  });

  return router;
}

module.exports = { createBrandingRoutes, publicProfile };
