// The firm profile: the company name and logo printed in the header of every
// report (Word, PDF and the on-screen viewer). One profile for the whole
// deployment, edited by admins. Kept in Postgres when DATABASE_URL is set (so
// it survives redeploys on hosts with an ephemeral disk), else in a JSON file.
// Reads are synchronous from memory, so report generation never waits on it.

const fs = require('fs');
const path = require('path');
const { imageInfo } = require('./image');
const { createSettingsBackend, memoryBackend } = require('../settings/backend');

const DEFAULT_LOGO_FILE = path.join(__dirname, '..', '..', 'public', 'assets', 'brand', 'bizzzup-logo.png');
const DEFAULT_PROFILE = Object.freeze({ companyName: 'Bizzzup', logo: 'default', updatedBy: null, updatedAt: null });
const MAX_NAME_LENGTH = 120;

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
  const backend = await createSettingsBackend({ pool, filePath, key: 'branding' });
  return makeStore(backend, await backend.load(), now);
}

/** Kept in memory only (tests, and apps created without a store): starts at the default profile. */
function createMemoryBrandingStore({ now = () => new Date() } = {}) {
  return makeStore(memoryBackend(), null, now);
}

module.exports = { createBrandingStore, createMemoryBrandingStore, checkCompanyName, DEFAULT_PROFILE };
