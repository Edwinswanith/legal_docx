// The firm's own Gemini API key, entered by an admin in Settings. Every
// Gemini call uses it (client.js asks for the current key on each call);
// GEMINI_API_KEY in the server's environment is only a fallback, and once it
// is removed the firm's key is the only one.
//
// The key is encrypted at rest (AES-256-GCM, key derived from SETTINGS_SECRET
// or else SESSION_SECRET), held decrypted only in memory, and never sent back
// to a browser — pages see the last four characters.

const crypto = require('crypto');
const { createSettingsBackend, memoryBackend } = require('../settings/backend');

// Older keys look like "AIza…" (39 chars); newer ones like "AQ.…" (with dots, longer).
const KEY_FORMAT = /^[A-Za-z0-9._-]{30,200}$/;
const SALT = 'title-scrutiny/settings';

function encryptionKey(secret) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret), SALT, 'gemini-api-key', 32));
}

function encrypt(text, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decrypt(box, key) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]).toString('utf8');
}

const hintOf = (apiKey) => `…${apiKey.slice(-4)}`;

/** @returns {{ ok: true, value: string } | { ok: false, error: string }} */
function checkKeyFormat(value) {
  const apiKey = typeof value === 'string' ? value.trim() : '';
  if (!apiKey) return { ok: false, error: 'Paste the Gemini API key.' };
  if (!KEY_FORMAT.test(apiKey)) return { ok: false, error: 'That does not look like a Gemini API key — copy it again from Google AI Studio.' };
  return { ok: true, value: apiKey };
}

/**
 * @param {{ backend: object, loaded: object|null, secret: string, envKey?: () => string|undefined, verify: (key: string) => Promise<{ ok: boolean, error?: string }>, now?: () => Date, logger?: Console }} deps
 */
function makeKeyStore({ backend, loaded, secret, envKey = () => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY, verify, now = () => new Date(), logger = console }) {
  const cryptoKey = encryptionKey(secret);
  let record = loaded;
  let saved = null; // the decrypted key
  let unreadable = false;
  if (record) {
    try {
      saved = decrypt(record.box, cryptoKey);
    } catch {
      // The server secret changed since the key was saved: it must be entered again.
      unreadable = true;
      logger.warn('[gemini-key] the saved Gemini API key cannot be decrypted (server secret changed) — an admin must enter it again in Settings.');
    }
  }

  return {
    /** The key every Gemini call should use now, or null. */
    current: () => saved || envKey() || null,

    /** What pages may know: where the key comes from, never the key. */
    status() {
      const source = saved ? 'settings' : envKey() ? 'environment' : 'none';
      return {
        configured: source !== 'none',
        source,
        hint: saved ? record.hint : null,
        setBy: saved ? record.setBy : null,
        setAt: saved ? record.setAt : null,
        unreadable,
      };
    },

    /** Checks the key with Google, then saves it. */
    async set(value, by) {
      const format = checkKeyFormat(value);
      if (!format.ok) return format;
      const verdict = await verify(format.value);
      if (!verdict.ok) return verdict;
      const next = { box: encrypt(format.value, cryptoKey), hint: hintOf(format.value), setBy: by, setAt: now().toISOString() };
      await backend.save(next);
      record = next;
      saved = format.value;
      unreadable = false;
      return { ok: true };
    },

    async remove() {
      await backend.remove();
      record = null;
      saved = null;
      unreadable = false;
      return { ok: true };
    },
  };
}

/**
 * @param {{ pool?: object, filePath?: string, secret: string, verify: Function, envKey?: Function, logger?: Console }} opts
 */
async function createKeyStore({ pool = null, filePath, ...rest }) {
  const backend = await createSettingsBackend({ pool, filePath, key: 'gemini_api_key' });
  return makeKeyStore({ backend, loaded: await backend.load(), ...rest });
}

/** In memory only (tests, and apps created without one). */
function createMemoryKeyStore(opts = {}) {
  return makeKeyStore({ backend: memoryBackend(), loaded: null, secret: 'memory-only-secret-memory-only-secret', verify: async () => ({ ok: true }), ...opts });
}

module.exports = { createKeyStore, createMemoryKeyStore, checkKeyFormat, encrypt, decrypt, encryptionKey };
