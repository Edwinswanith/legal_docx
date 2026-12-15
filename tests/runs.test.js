const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { FileRunStore, PgRunStore, createRunStore } = require('../src/runs/run-store');
const { createRunManager } = require('../src/runs/manager');
const { spendByMonth } = require('../src/runs/routes');
const { createTimings } = require('../src/pipeline/timings');
const { FileUserStore } = require('../src/auth/user-store');
const { hashPassword } = require('../src/auth/password');
const { createApp } = require('../server');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const quiet = { info() {}, warn() {}, error() {}, log() {} };
const pdf = (label) => ({ label, storedName: `${label}.pdf`, buffer: Buffer.from('%PDF-1.4 <</Type /Page>>') });
const ID = '11111111-2222-3333-4444-555555555555';

// ---- store ----------------------------------------------------------------------

async function exerciseStore(store) {
  const record = { id: ID, startedBy: 'priya', startedAt: '2026-12-15T10:00:00Z', state: { status: 'done', files: [{}, {}], matters: [{}], usage: { inr: 12.5 } } };
  await store.save(record);
  assert.strictEqual((await store.get(ID)).startedBy, 'priya');
  assert.strictEqual(await store.get('not-an-id'), null);
  await store.save({ ...record, state: { ...record.state, usage: { inr: 20 } } }); // upsert
  const [summary] = await store.list({ startedBy: 'priya' });
  assert.deepStrictEqual([summary.documentCount, summary.matterCount, summary.inr], [2, 1, 20]);
  assert.strictEqual((await store.list({ startedBy: 'someone-else' })).length, 0);
  assert.strictEqual((await store.all()).length, 1);
}

test('file run store saves, updates and lists runs', async () => {
  await exerciseStore(await new FileRunStore(tmp('rs-')).init());
});

test('postgres run store keeps the same contract', async () => {
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  await exerciseStore(await createRunStore({ pool: new Pool() }));
});

// ---- manager ----------------------------------------------------------------------

function manager({ store, processBatch, maxConcurrent = 2, maxRunInr = () => null, now } = {}) {
  return createRunManager({
    store,
    rootDir: tmp('runs-'),
    timings: createTimings(null),
    docTypeLabel: () => 'Sale Deed',
    usdToInr: 95,
    processBatch,
    maxConcurrent,
    maxRunInr,
    logger: quiet,
    now,
  });
}

const fakeBatch = (gate) => async (files, { onProgress, onUsage }) => {
  await gate;
  files.forEach((f) => {
    onProgress(f.label, 'classified', { classification: { documentType: 'SALE_DEED', confidence: 'HIGH' } });
    onUsage({ step: 'extract', label: f.label, model: 'gemini-3.1-pro-preview', inputTokens: 1, outputTokens: 1, thinkingTokens: 0, totalTokens: 2, usd: 0.1, priced: true });
    onProgress(f.label, 'done', {});
  });
  return { matters: [], unclassified: [] };
};

const waitFor = async (fn, ms = 3000) => {
  const start = Date.now();
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('runs queue beyond the concurrency limit and finish in order', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const store = await new FileRunStore(tmp('rs-')).init();
  const m = manager({ store, processBatch: fakeBatch(gate), maxConcurrent: 1 });
  const a = await m.submit({ files: [pdf('a')], startedBy: 'priya' });
  const b = await m.submit({ files: [pdf('b')], startedBy: 'ravi' });
  const snapB = m.snapshot(await m.load(b), () => []);
  assert.strictEqual(snapB.status, 'queued');
  assert.strictEqual(snapB.queuePosition, 1);
  assert.deepStrictEqual(m.busy(), { active: 1, queued: 1 });
  release();
  await waitFor(async () => (await store.get(b))?.state.status === 'done');
  assert.strictEqual((await store.get(a)).state.status, 'done');
  assert.ok(fs.existsSync(path.join(m.uploadsDirOf(a), 'a.pdf')));
  assert.strictEqual((await store.get(a)).usageEntries.length, 1); // kept for later translations
});

test('a run left running by a restart is marked as interrupted', async () => {
  const store = await new FileRunStore(tmp('rs-')).init();
  const first = manager({ store, processBatch: () => new Promise(() => {}) });
  const id = await first.submit({ files: [pdf('a')], startedBy: 'priya' });
  await waitFor(async () => (await store.get(id))?.state.status === 'running');
  const second = manager({ store, processBatch: fakeBatch() });
  await second.recover();
  const rec = await store.get(id);
  assert.strictEqual(rec.state.status, 'error');
  assert.match(rec.state.error, /restart/);
});

test('a saved run comes back with its cost, and later usage adds to it', async () => {
  const store = await new FileRunStore(tmp('rs-')).init();
  const m1 = manager({ store, processBatch: fakeBatch() });
  const id = await m1.submit({ files: [pdf('a')], startedBy: 'priya' });
  await waitFor(async () => (await store.get(id))?.state.status === 'done');
  const m2 = manager({ store, processBatch: fakeBatch() });
  const entry = await m2.load(id);
  assert.strictEqual(entry.state.get().usage.calls, 1);
  entry.state.addUsage({ step: 'translate', label: 'a', model: 'gemini-3.8-flash', inputTokens: 1, outputTokens: 1, thinkingTokens: 0, totalTokens: 2, usd: 0.05, priced: true });
  assert.strictEqual(entry.state.get().usage.calls, 2);
});

test('retention deletes old scans but keeps the run', async () => {
  let t = Date.parse('2026-12-01T00:00:00Z');
  const now = () => new Date(t);
  const store = await new FileRunStore(tmp('rs-')).init();
  const m = manager({ store, processBatch: fakeBatch(), now });
  const id = await m.submit({ files: [pdf('a')], startedBy: 'priya' });
  await waitFor(async () => (await store.get(id))?.state.status === 'done');
  assert.strictEqual(await m.sweepUploads(30), 0); // too recent
  t += 31 * 24 * 3600 * 1000;
  assert.strictEqual(await m.sweepUploads(30), 1);
  assert.ok(!fs.existsSync(m.uploadsDirOf(id)));
  const rec = await store.get(id);
  assert.ok(rec.uploadsDeletedAt);
  assert.strictEqual(rec.state.status, 'done');
  assert.strictEqual(await m.sweepUploads(30), 0); // once only
  assert.strictEqual(await m.sweepUploads(0), 0); // 0 = keep forever
});

test('spend is summed per user per month', () => {
  const rows = spendByMonth([
    { startedAt: '2026-12-02', startedBy: 'priya', documentCount: 3, inr: 10 },
    { startedAt: '2026-12-20', startedBy: 'priya', documentCount: 1, inr: 5 },
    { startedAt: '2026-11-20', startedBy: 'ravi', documentCount: 2, inr: 7 },
  ]);
  assert.deepStrictEqual(rows[0], { month: '2026-12', user: 'priya', runs: 2, documents: 4, inr: 15 });
  assert.strictEqual(rows[1].month, '2026-11');
});

// ---- HTTP: who can see what ---------------------------------------------------------

async function signIn(base, username, password) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ username, password }),
  });
  assert.strictEqual(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

test('users see only their own runs; admins see all; uploads queue and finish', async () => {
  const users = await new FileUserStore(path.join(tmp('us-'), 'users.json')).init();
  await users.create({ username: 'admin', passwordHash: await hashPassword('admin-password'), role: 'admin' });
  await users.create({ username: 'priya', passwordHash: await hashPassword('priya-password'), role: 'user' });
  await users.create({ username: 'ravi', passwordHash: await hashPassword('ravi-password'), role: 'user' });
  const store = await new FileRunStore(tmp('rs-')).init();
  const m = manager({ store, processBatch: fakeBatch() });
  const app = createApp({ store: users, secret: 'x'.repeat(40), logger: quiet, manager: m });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const priya = await signIn(base, 'priya', 'priya-password');
    const ravi = await signIn(base, 'ravi', 'ravi-password');
    const admin = await signIn(base, 'admin', 'admin-password');
    const form = new FormData();
    form.append('files', new Blob(['%PDF-1.4 <</Type /Page>>'], { type: 'application/pdf' }), 'deed.pdf');
    const up = await fetch(`${base}/api/runs`, { method: 'POST', headers: { cookie: priya, 'X-Requested-With': 'fetch' }, body: form });
    const { id } = await up.json();
    await waitFor(async () => (await store.get(id))?.state.status === 'done');

    const get = (cookie, url) => fetch(`${base}${url}`, { headers: { cookie } });
    assert.strictEqual((await get(priya, `/api/runs/${id}`)).status, 200);
    assert.strictEqual((await get(ravi, `/api/runs/${id}`)).status, 404); // not theirs
    assert.strictEqual((await get(admin, `/api/runs/${id}`)).status, 200);
    assert.strictEqual((await get(ravi, `/runs/${id}/files/deed.pdf`)).status, 404);
    assert.strictEqual((await get(priya, `/runs/${id}/files/deed.pdf`)).status, 200);
    assert.strictEqual((await (await get(priya, '/api/runs')).json()).runs.length, 1);
    assert.strictEqual((await (await get(ravi, '/api/runs')).json()).runs.length, 0);
    assert.strictEqual((await (await get(admin, '/api/runs')).json()).runs.length, 1);
    assert.strictEqual((await get(priya, '/api/runs/spend')).status, 403);
    assert.strictEqual((await (await get(admin, '/api/runs/spend')).json()).months[0].user, 'priya');
    assert.strictEqual((await (await get(priya, '/api/status')).json()).id, id);
    assert.strictEqual((await (await get(ravi, '/api/status')).json()).status, 'idle');
    assert.strictEqual((await get(priya, '/api/runs/../../etc')).status, 404);
  } finally {
    server.close();
  }
});
