// Where finished (and in-progress) runs are kept so they survive a restart:
// who ran it, when, the documents and their results, the cost, translations,
// and whether the source scans have been deleted under the retention policy.
// Postgres when DATABASE_URL is set (same database as the user accounts),
// otherwise one JSON file per run under data/runs/. Same contract for both.

const fs = require('fs');
const path = require('path');

const ID_RE = /^[a-f0-9-]{36}$/;
const copy = (v) => (v === null || v === undefined ? null : structuredClone(v));

// Summary fields kept alongside the full record so lists don't load everything.
const summaryOf = (r) => ({
  id: r.id,
  startedBy: r.startedBy,
  startedAt: r.startedAt,
  finishedAt: r.state?.finishedAt || null,
  status: r.state?.status || 'queued',
  documentCount: r.state?.files?.length || 0,
  matterCount: r.state?.matters?.length || 0,
  inr: r.state?.usage?.inr || 0,
  uploadsDeletedAt: r.uploadsDeletedAt || null,
});

class FileRunStore {
  constructor(dir) {
    this.dir = dir;
  }

  async init() {
    return this.initSync();
  }

  initSync() {
    fs.mkdirSync(this.dir, { recursive: true });
    return this;
  }

  file(id) {
    if (!ID_RE.test(id)) throw new Error('bad run id');
    return path.join(this.dir, `${id}.json`);
  }

  async save(record) {
    const tmp = `${this.file(record.id)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, this.file(record.id)); // never leave a half-written record
    return copy(record);
  }

  async get(id) {
    if (!ID_RE.test(id)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
    } catch {
      return null;
    }
  }

  async all() {
    return fs.readdirSync(this.dir).filter((f) => f.endsWith('.json'))
      .map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')); } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }

  async list({ startedBy = null, limit = 100 } = {}) {
    return (await this.all()).filter((r) => !startedBy || r.startedBy === startedBy).slice(0, limit).map(summaryOf);
  }
}

class PgRunStore {
  constructor(pool) {
    this.pool = pool;
  }

  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS app_runs (
        id TEXT PRIMARY KEY,
        started_by TEXT NOT NULL,
        started_at TIMESTAMPTZ NOT NULL,
        record JSONB NOT NULL
      )`);
    await this.pool.query('CREATE INDEX IF NOT EXISTS app_runs_started_at ON app_runs (started_at DESC)');
    return this;
  }

  async save(record) {
    await this.pool.query(
      `INSERT INTO app_runs (id, started_by, started_at, record) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET record = EXCLUDED.record`,
      [record.id, record.startedBy, record.startedAt, JSON.stringify(record)],
    );
    return copy(record);
  }

  async get(id) {
    if (!ID_RE.test(id)) return null;
    const row = (await this.pool.query('SELECT record FROM app_runs WHERE id = $1', [id])).rows[0];
    return row ? (typeof row.record === 'string' ? JSON.parse(row.record) : row.record) : null;
  }

  async all() {
    const rows = (await this.pool.query('SELECT record FROM app_runs ORDER BY started_at DESC')).rows;
    return rows.map((r) => (typeof r.record === 'string' ? JSON.parse(r.record) : r.record));
  }

  async list({ startedBy = null, limit = 100 } = {}) {
    const rows = startedBy
      ? (await this.pool.query('SELECT record FROM app_runs WHERE started_by = $1 ORDER BY started_at DESC LIMIT $2', [startedBy, limit])).rows
      : (await this.pool.query('SELECT record FROM app_runs ORDER BY started_at DESC LIMIT $1', [limit])).rows;
    return rows.map((r) => summaryOf(typeof r.record === 'string' ? JSON.parse(r.record) : r.record));
  }
}

async function createRunStore({ databaseUrl, dir, pool = null }) {
  if (pool || databaseUrl) {
    let db = pool;
    if (!db) {
      const { Pool } = require('pg');
      const local = /localhost|127\.0\.0\.1/.test(databaseUrl);
      db = new Pool({ connectionString: databaseUrl, ssl: local ? false : { rejectUnauthorized: true } });
    }
    return new PgRunStore(db).init();
  }
  return new FileRunStore(dir).init();
}

module.exports = { createRunStore, FileRunStore, PgRunStore, summaryOf };
