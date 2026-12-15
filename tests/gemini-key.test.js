const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createKeyStore, createMemoryKeyStore, checkKeyFormat } = require('../src/gemini/key-store');
const { keyProblem } = require('../src/gemini/key-problems');
const client = require('../src/gemini/client');
const { FileUserStore } = require('../src/auth/user-store');
const { hashPassword } = require('../src/auth/password');
const { createApp } = require('../server');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const quiet = { info() {}, warn() {}, error() {}, log() {} };
const KEY = `AIzaSy${'A'.repeat(29)}wxyz`;
const OTHER = `AIzaSy${'B'.repeat(29)}9876`;
const SECRET = 's'.repeat(40);
const accept = async () => ({ ok: true });

test('the key format check rejects obvious mistakes', () => {
  assert.strictEqual(checkKeyFormat(` ${KEY} `).value, KEY);
  const newStyle = `AQ.${'Ab3_-'.repeat(10)}`;
  assert.strictEqual(checkKeyFormat(newStyle).value, newStyle, 'newer AQ. keys with dots are accepted');
  assert.strictEqual(checkKeyFormat('').ok, false);
  assert.strictEqual(checkKeyFormat('not a key').ok, false);
  assert.strictEqual(checkKeyFormat(`${KEY}"; drop`).ok, false);
  assert.strictEqual(checkKeyFormat(42).ok, false);
});

test('a saved key is encrypted on disk, survives a restart and wins over the environment', async () => {
  const filePath = path.join(tmp('gk-'), 'gemini-key.json');
  const store = await createKeyStore({ filePath, secret: SECRET, verify: accept, envKey: () => 'env-key', logger: quiet });
  assert.deepStrictEqual([store.current(), store.status().source], ['env-key', 'environment']);

  assert.deepStrictEqual(await store.set(KEY, 'priya'), { ok: true });
  const onDisk = fs.readFileSync(filePath, 'utf8');
  assert.ok(!onDisk.includes(KEY) && !onDisk.includes('AAAAAAAAAA'), 'the key is not stored in clear text');
  assert.strictEqual((fs.statSync(filePath).mode & 0o777).toString(8), '600');

  const again = await createKeyStore({ filePath, secret: SECRET, verify: accept, envKey: () => 'env-key', logger: quiet });
  assert.strictEqual(again.current(), KEY);
  const status = again.status();
  assert.deepStrictEqual([status.source, status.hint, status.setBy], ['settings', '…wxyz', 'priya']);
  assert.ok(!JSON.stringify(status).includes(KEY.slice(0, -4)), 'status never carries the key');

  await again.remove();
  assert.strictEqual(again.current(), 'env-key');
  const reopened = await createKeyStore({ filePath, secret: SECRET, verify: accept, envKey: () => undefined, logger: quiet });
  assert.deepStrictEqual([reopened.current(), reopened.status().configured], [null, false]);
});

test('a changed server secret makes the saved key unreadable, not wrong', async () => {
  const filePath = path.join(tmp('gk-'), 'gemini-key.json');
  await (await createKeyStore({ filePath, secret: SECRET, verify: accept, envKey: () => undefined, logger: quiet })).set(KEY, 'priya');
  const warnings = [];
  const store = await createKeyStore({ filePath, secret: 't'.repeat(40), verify: accept, envKey: () => undefined, logger: { ...quiet, warn: (m) => warnings.push(m) } });
  assert.strictEqual(store.current(), null);
  assert.strictEqual(store.status().unreadable, true);
  assert.strictEqual(warnings.length, 1);
});

test('a key Google refuses is not saved', async () => {
  const store = createMemoryKeyStore({ envKey: () => undefined, verify: async () => ({ ok: false, error: 'Google rejected this key.' }) });
  assert.deepStrictEqual(await store.set(KEY, 'priya'), { ok: false, error: 'Google rejected this key.' });
  assert.strictEqual(store.current(), null);
});

test('the key is kept in Postgres when there is a database', async () => {
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  const pool = new Pool();
  await (await createKeyStore({ pool, secret: SECRET, verify: accept, envKey: () => undefined, logger: quiet })).set(KEY, 'priya');
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key = 'gemini_api_key'");
  assert.ok(!JSON.stringify(rows).includes(KEY));
  const again = await createKeyStore({ pool, secret: SECRET, verify: accept, envKey: () => undefined, logger: quiet });
  assert.strictEqual(again.current(), KEY);
});

test('every Gemini client is built with the key the provider gives now', () => {
  try {
    let current = KEY;
    client.setApiKeyProvider(() => current);
    assert.ok(client.createClient());
    current = null;
    assert.throws(() => client.createClient(), (err) => keyProblem(err) && /Settings/.test(keyProblem(err)));
  } finally {
    client.setApiKeyProvider(null);
  }
});

test('Google key errors become plain messages', () => {
  assert.match(keyProblem({ status: 400, message: 'API key not valid. Please pass a valid API key.' }), /key/i);
  assert.match(keyProblem({ status: 429, message: 'RESOURCE_EXHAUSTED' }), /quota|limit/i);
  assert.strictEqual(keyProblem(new Error('socket hang up')), null);
});

test('only admins manage the key; work that needs Gemini is refused without one', async () => {
  const users = await new FileUserStore(path.join(tmp('us-'), 'users.json')).init();
  await users.create({ username: 'priya', passwordHash: await hashPassword('priya-password'), role: 'admin' });
  await users.create({ username: 'ravi', passwordHash: await hashPassword('ravi-password'), role: 'user' });
  const checked = [];
  const keyStore = createMemoryKeyStore({
    envKey: () => undefined,
    verify: async (k) => { checked.push(k); return k === KEY ? { ok: true } : { ok: false, error: 'Google rejected this key.' }; },
  });
  const server = createApp({ store: users, secret: 'x'.repeat(40), logger: quiet, keyStore }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const login = async (u, p) => (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify({ username: u, password: p }) })).headers.get('set-cookie').split(';')[0];
    const admin = await login('priya', 'priya-password');
    const user = await login('ravi', 'ravi-password');
    const call = async (method, url, body, cookie = admin) => {
      const res = await fetch(`${base}${url}`, { method, headers: { cookie, 'X-Requested-With': 'fetch', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const upload = async () => {
      const form = new FormData();
      form.append('files', new Blob(['%PDF-1.4']), 'deed.pdf');
      const res = await fetch(`${base}/api/runs`, { method: 'POST', headers: { cookie: user, 'X-Requested-With': 'fetch' }, body: form });
      return { status: res.status, body: await res.json() };
    };

    assert.deepStrictEqual((await call('GET', '/api/gemini-key', null, user)).body, { configured: false });
    const blocked = await upload();
    assert.deepStrictEqual([blocked.status, blocked.body.code], [409, 'NO_GEMINI_KEY']);
    assert.match(blocked.body.error, /Settings/);

    assert.strictEqual((await call('PUT', '/api/admin/gemini-key', { apiKey: KEY }, user)).status, 403);
    assert.strictEqual((await call('DELETE', '/api/admin/gemini-key', null, user)).status, 403);
    assert.strictEqual((await call('GET', '/settings', null, user)).status, 403);
    assert.strictEqual((await fetch(`${base}/profile`, { headers: { cookie: admin }, redirect: 'manual' })).headers.get('location'), '/settings');

    const refused = await call('PUT', '/api/admin/gemini-key', { apiKey: OTHER });
    assert.deepStrictEqual([refused.status, refused.body.error], [400, 'Google rejected this key.']);
    assert.strictEqual((await call('PUT', '/api/admin/gemini-key', { apiKey: 'short' })).status, 400);
    assert.deepStrictEqual(checked, [OTHER], 'a malformed key never reaches Google');

    const saved = await call('PUT', '/api/admin/gemini-key', { apiKey: KEY });
    assert.strictEqual(saved.status, 200);
    assert.deepStrictEqual([saved.body.source, saved.body.hint, saved.body.setBy], ['settings', '…wxyz', 'priya']);
    assert.ok(!JSON.stringify(saved.body).includes(KEY));
    assert.deepStrictEqual((await call('GET', '/api/gemini-key', null, user)).body, { configured: true });
    assert.strictEqual(keyStore.current(), KEY);

    assert.strictEqual((await call('DELETE', '/api/admin/gemini-key')).body.configured, false);
    assert.strictEqual((await upload()).status, 409);
  } finally {
    server.close();
  }
});
