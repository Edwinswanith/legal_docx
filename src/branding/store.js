// The firm profile: the company name and logo printed in the header of every
// report (Word, PDF and the on-screen viewer). One profile for the whole
// deployment, edited by admins. Kept in Postgres when DATABASE_URL is set (so
// it survives redeploys on hosts with an ephemeral disk), else in a JSON file.
// Reads are synchronous from memory, so report generation never waits on it.

const fs = require('fs');
const path = require('path');
const { imageInfo } = require('./image');

const DEFAULT_LOGO_FILE = path.join(__dirname, '..', '..', 'public', 'assets', 'brand', 'bizzzup-logo.png');
const DEFAULT_PROFILE = Object.freeze({ companyName: 'Bizzzup', logo: 'default', updatedBy: null, updatedAt: null });
const MAX_NAME_LENGTH = 120;
const SETTINGS_KEY = 'branding';

let defaultLogo = null;
function loadDefaultLogo() {
  if (!defaultLogo) {
    const buffer = fs.readFileSync(DEFAULT_LOGO_FILE);
    defaultLogo = Object.freeze({ ...imageInfo(buffer), buffer });
  }
  return defaultLogo;
}

/** @returns {{ ok: true, value: string } | { ok: false, error: string }} */
function checkCompanyName(value) {
  const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!name) return { ok: false, error: 'Enter the company name.' };
  if (name.length > MAX_NAME_LENGTH) return { ok: false, error: `Keep the company name under ${MAX_NAME_LENGTH} characters.` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: 'The company name has characters that cannot be printed.' };
  return { ok: true, value: name };
}

// Stored form → what the report needs (logo as bytes, or null for none).
function resolve(stored) {
  const logo = stored.logo === 'default' ? loadDefaultLogo()
    : stored.logo && stored.logo.base64 ? { mime: stored.logo.mime, type: stored.logo.type, width: stored.logo.width, height: stored.logo.height, buffer: Buffer.from(stored.logo.base64, 'base64') }
      : null;
  return Object.freeze({
    companyName: stored.companyName,
    logo,
    logoKind: stored.logo === 'default' ? 'default' : logo ? 'custom' : 'none',
    updatedBy: stored.updatedBy || null,
    updatedAt: stored.updatedAt || null,
  });
}

class FileBackend {
  constructor(filePath) { this.filePath = filePath; }
  async load() {
    return fs.existsSync(this.filePath) ? JSON.parse(fs.readFileSync(this.filePath, 'utf8')) : null;
  }
  async save(record) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, this.filePath);
  }
}

class PgBackend {
  constructor(pool) { this.pool = pool; }
  async init() {
    // Checked first rather than CREATE TABLE IF NOT EXISTS alone, which the
    // in-memory Postgres used in tests cannot repeat on an existing table.
    const exists = (await this.pool.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'app_settings'")).rows.length > 0;
    if (!exists) {
      await this.pool.query('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    }
  }
  async load() {
    const row = (await this.pool.query('SELECT value FROM app_settings WHERE key = $1', [SETTINGS_KEY])).rows[0];
    return row ? (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) : null;
  }
  async save(record) {
    await this.pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [SETTINGS_KEY, JSON.stringify(record)],
    );
  }
}

// The store around a loaded profile; the backend only persists it.
function makeStore(backend, loaded, now) {
  let stored = { ...DEFAULT_PROFILE, ...(loaded || {}) };
  let current = resolve(stored);
  return {
    /** The profile for report headers. */
    get: () => current,
    /**
     * @param {{ companyName: string, logo?: 'keep'|'default'|'none'|{ mime, type, width, height, buffer } }} change
     *   companyName is checked here; a logo object must already be checked (image.js parseLogoDataUrl).
     */
    async update({ companyName, logo = 'keep' }, by) {
      const name = checkCompanyName(companyName);
      if (!name.ok) return name;
      const nextLogo = logo === 'keep' ? stored.logo
        : logo === 'default' ? 'default'
          : logo === 'none' ? null
            : { mime: logo.mime, type: logo.type, width: logo.width, height: logo.height, base64: logo.buffer.toString('base64') };
      const next = { companyName: name.value, logo: nextLogo, updatedBy: by, updatedAt: now().toISOString() };
      await backend.save(next);
      stored = next;
      current = resolve(next);
      return { ok: true, profile: current };
    },
  };
}

/**
 * @param {{ pool?: object, filePath?: string, now?: () => Date }} opts  pool: a pg Pool (Postgres); else filePath
 */
async function createBrandingStore({ pool = null, filePath, now = () => new Date() }) {
  const backend = pool ? new PgBackend(pool) : new FileBackend(filePath);
  if (backend.init) await backend.init();
  return makeStore(backend, await backend.load(), now);
}

/** Kept in memory only (tests, and apps created without a store): starts at the default profile. */
function createMemoryBrandingStore({ now = () => new Date() } = {}) {
  return makeStore({ save: async () => {} }, null, now);
}

module.exports = { createBrandingStore, createMemoryBrandingStore, checkCompanyName, DEFAULT_PROFILE };
