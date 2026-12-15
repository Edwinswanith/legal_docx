// Where a firm-wide setting (the firm profile, the Gemini API key) is kept:
// one row per setting in Postgres when there is a database (survives
// redeploys), else one JSON file per setting.

const fs = require('fs');
const path = require('path');

class FileBackend {
  constructor(filePath) { this.filePath = filePath; }
  async load() {
    return fs.existsSync(this.filePath) ? JSON.parse(fs.readFileSync(this.filePath, 'utf8')) : null;
  }
  async save(record) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
  async remove() {
    if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
  }
}

class PgBackend {
  constructor(pool, key) { this.pool = pool; this.key = key; }
  async init() {
    // Checked first rather than CREATE TABLE IF NOT EXISTS alone, which the
    // in-memory Postgres used in tests cannot repeat on an existing table.
    const exists = (await this.pool.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'app_settings'")).rows.length > 0;
    if (!exists) {
      await this.pool.query('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    }
  }
  async load() {
    const row = (await this.pool.query('SELECT value FROM app_settings WHERE key = $1', [this.key])).rows[0];
    return row ? (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) : null;
  }
  async save(record) {
    await this.pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [this.key, JSON.stringify(record)],
    );
  }
  async remove() {
    await this.pool.query('DELETE FROM app_settings WHERE key = $1', [this.key]);
  }
}

const memoryBackend = () => {
  let value = null;
  return { load: async () => value, save: async (v) => { value = v; }, remove: async () => { value = null; } };
};

/** @param {{ pool?: object, filePath?: string, key: string }} opts */
async function createSettingsBackend({ pool = null, filePath, key }) {
  const backend = pool ? new PgBackend(pool, key) : new FileBackend(filePath);
  if (backend.init) await backend.init();
  return backend;
}

module.exports = { createSettingsBackend, memoryBackend };
