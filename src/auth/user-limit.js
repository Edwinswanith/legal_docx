// Per-user request limits on the endpoints that spend Gemini money: a
// signed-in user (or a script with their cookie) can't start runs or
// translations in a loop. Counts every request in a rolling window; uses the
// same in-memory limiter as login, so it is per process.

const { createLimiter } = require('./rate-limit');

const HOUR_MS = 60 * 60 * 1000;
const limitFromEnv = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/**
 * @param {{ max: number, windowMs?: number, what: string, now?: () => number }} opts
 * @returns {import('express').RequestHandler} must run after requireUser
 */
function perUserLimit({ max, windowMs = HOUR_MS, what, now }) {
  const limiter = createLimiter({ max, windowMs, now });
  return (req, res, next) => {
    const key = req.user?.username;
    if (!key) return next();
    if (limiter.isBlocked(key)) {
      const wait = limiter.retryAfterSeconds(key);
      res.set('Retry-After', String(wait));
      return res.status(429).json({ error: `Too many ${what} — the limit is ${max} an hour. Try again in ${Math.ceil(wait / 60)} minute(s).` });
    }
    limiter.fail(key);
    return next();
  };
}

const runLimit = () => perUserLimit({ max: limitFromEnv('RUNS_PER_HOUR', 20), what: 'uploads' });
const translationLimit = () => perUserLimit({ max: limitFromEnv('TRANSLATIONS_PER_HOUR', 30), what: 'translations' });

module.exports = { perUserLimit, runLimit, translationLimit };
