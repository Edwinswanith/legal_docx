// The firm's Gemini API key, managed from Settings.
//
//   GET    /api/gemini-key          whether a key is set up (any signed-in user; admins also see
//                                  the last four characters and who set it)
//   PUT    /api/admin/gemini-key    { apiKey }  checked with Google, then saved (admin)
//   DELETE /api/admin/gemini-key    remove the saved key (admin)
//
// The key itself is never sent back.

const express = require('express');
const { perUserLimit } = require('../auth/user-limit');
const { NO_KEY } = require('./key-problems');

/** Refuses work that needs Gemini when no key is set up (before any upload is stored). */
function requireGeminiKey(keyStore) {
  return (_req, res, next) => (keyStore.current() ? next() : res.status(409).json({ error: NO_KEY, code: 'NO_GEMINI_KEY' }));
}

/**
 * @param {{ keyStore: object, auth: { requireUser: Function, requireAdmin: Function }, logger?: Console }} deps
 */
function createKeyRoutes({ keyStore, auth, logger = console }) {
  const router = express.Router();
  // A key check calls Google; ten an hour is plenty for an admin and stops
  // the form being used to test keys in bulk.
  const checksPerAdmin = perUserLimit({ max: 10, what: 'key checks' });

  router.get('/api/gemini-key', auth.requireUser, (req, res) => {
    const status = keyStore.status();
    if (req.user.role === 'admin') return res.json(status);
    return res.json({ configured: status.configured });
  });

  router.put('/api/admin/gemini-key', auth.requireAdmin, checksPerAdmin, express.json({ limit: '2kb' }), async (req, res, next) => {
    try {
      const result = await keyStore.set(req.body?.apiKey, req.user.username);
      if (!result.ok) return res.status(400).json({ error: result.error });
      logger.info?.(`[gemini-key] key replaced by ${req.user.username}`);
      return res.json(keyStore.status());
    } catch (err) {
      return next(err);
    }
  });

  router.delete('/api/admin/gemini-key', auth.requireAdmin, async (req, res, next) => {
    try {
      await keyStore.remove();
      logger.info?.(`[gemini-key] saved key removed by ${req.user.username}`);
      return res.json(keyStore.status());
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createKeyRoutes, requireGeminiKey };
