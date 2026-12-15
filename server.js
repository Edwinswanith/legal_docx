// The upload UI: a small server around the same pipeline the CLI uses
// (src/pipeline/run-batch.js). Every upload becomes its own run with an id
// and folder (src/runs/manager.js), saved so it survives a restart; several
// runs can be processed at once and each user sees their own history.

const fs = require('fs');
const os = require('os');
const path = require('path');

try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch {
  // fall back to whatever is already in process.env (e.g. a platform's env UI)
}

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { processBatch } = require('./src/pipeline/run-batch');
const { createTimings } = require('./src/pipeline/timings');
const { DOC_TYPES } = require('./src/registry/doc-types');
const { createUserStore } = require('./src/auth/user-store');
const { createAuth, ensureBootstrapAdmin } = require('./src/auth/routes');
const { usdToInrRate, priceSheet } = require('./src/usage/pricing');
const { createCostEstimator } = require('./src/usage/estimate');
const { modelFor } = require('./src/gemini/models');
const { CONSENSUS_RUNS, CONSENSUS_MODE } = require('./src/pipeline/ingest');
const { createGlossaryStore, parseGlossaryText } = require('./src/translate/glossary');
const { createBrandingStore, createMemoryBrandingStore } = require('./src/branding/store');
const { createBrandingRoutes } = require('./src/branding/routes');
const { createKeyStore, createMemoryKeyStore } = require('./src/gemini/key-store');
const { createKeyRoutes } = require('./src/gemini/key-routes');
const { setApiKeyProvider, checkGeminiKey } = require('./src/gemini/client');
const { FileRunStore, createRunStore } = require('./src/runs/run-store');
const { createRunManager } = require('./src/runs/manager');
const { createRunRoutes } = require('./src/runs/routes');

const PORT = process.env.PORT || 4174;
const DATA_DIR = path.join(__dirname, 'data');
const RUNS_DIR = path.join(__dirname, 'output', 'runs');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024, files: 20 } });

const docTypeLabel = (id) => DOC_TYPES.find((t) => t.id === id)?.label || 'Unrecognised document';
const positiveNumber = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const maxRunInr = () => positiveNumber(process.env.MAX_RUN_INR);
const maxConcurrentRuns = () => positiveNumber(process.env.MAX_CONCURRENT_RUNS) || 2;
// Source scans are deleted this many days after a run finishes (0 = keep).
const retentionDays = () => (process.env.RETENTION_DAYS === '0' ? 0 : positiveNumber(process.env.RETENTION_DAYS) || 30);

const glossaryStore = createGlossaryStore(path.join(DATA_DIR, 'glossary.json'));
const costEstimator = createCostEstimator({ filePath: path.join(DATA_DIR, 'cost-factor.json') });

// What the estimate assumes about how the pipeline is configured right now.
const estimateConfig = () => ({
  models: { classify: modelFor('classify'), extract: modelFor('extract') },
  minReadings: CONSENSUS_MODE === 'always' ? CONSENSUS_RUNS : 1,
  maxReadings: CONSENSUS_RUNS,
  usdToInr: usdToInrRate(),
});

// Teach the estimate from a finished run: only documents that were read
// count, so a budget stop or a failed file doesn't skew the correction.
function learnCost(state) {
  const read = state.files.filter((f) => f.stage === 'done' && f.pages);
  if (!read.length || read.length !== state.files.filter((f) => f.stage === 'done').length) return;
  const predicted = costEstimator.estimate(read.map((f) => ({ pages: f.pages })), estimateConfig()).inrLikely;
  const actual = read.reduce((n, f) => n + (state.usage.byDocument[f.label]?.inr || 0), 0);
  costEstimator.record(actual, predicted);
}

function buildManager(store, { rootDir = RUNS_DIR, logger = console, processBatchFn = processBatch } = {}) {
  return createRunManager({
    store,
    rootDir,
    timings: createTimings(path.join(DATA_DIR, 'timings.json')),
    docTypeLabel,
    usdToInr: usdToInrRate(),
    processBatch: processBatchFn,
    maxConcurrent: maxConcurrentRuns(),
    maxRunInr,
    onRunFinished: learnCost,
    logger,
  });
}

const PUBLIC_DIR = path.join(__dirname, 'public');

// Client-supplied filenames become paths on disk. Reduce each to a plain,
// unique file name inside the run's uploads folder ("..", "", "a/b" and duplicates
// included) before anything is deleted or written.
function safeUploadNames(files) {
  const seen = new Set();
  return files.map((f, i) => {
    const base = path.basename(String(f.originalname || '').replace(/\\/g, '/'));
    const cleaned = base.replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, '_').replace(/^\.+/, '').trim();
    let storedName = cleaned && cleaned.length <= 120 ? cleaned : `document-${i + 1}.pdf`;
    if (seen.has(storedName)) storedName = `${i + 1}-${storedName}`;
    seen.add(storedName);
    return { label: path.basename(storedName, path.extname(storedName)), buffer: f.buffer, storedName };
  });
}

// Builds the app around an already-initialised user store, so tests can pass
// their own store and secret without touching the environment.
function createApp({ store, secret, secure = false, logger = console, manager = null, translate, prepareFile, translateReport, branding = createMemoryBrandingStore(), keyStore = createMemoryKeyStore({ envKey: () => 'test-key-from-environment' }) }) {
  // Tests that only exercise logins get a throwaway run folder.
  const runs = manager || buildManager(new FileRunStore(fs.mkdtempSync(path.join(os.tmpdir(), 'runs-'))).initSync(), {
    rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'run-files-')),
    logger,
  });
  const app = express();
  app.set('trust proxy', 1); // Render terminates TLS in front of us; needed for req.ip and Secure cookies
  app.disable('x-powered-by');

  const auth = createAuth({ store, secret, secure, logger });
  app.use('/assets', express.static(path.join(PUBLIC_DIR, 'assets'), { maxAge: 0 }));
  app.use(auth.router);

  // --- pages ---------------------------------------------------------------
  app.get('/login', async (req, res, next) => {
    try {
      if (await auth.currentUser(req)) return res.redirect('/');
      return res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
    } catch (err) { return next(err); }
  });
  app.get('/admin', auth.requireAdmin, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin.html')));
  app.get('/', auth.requireUser, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

  // --- pipeline (any signed-in user) -----------------------------------------
  app.get('/api/registry', auth.requireUser, (_req, res) => {
    res.json(DOC_TYPES.map((t) => ({ id: t.id, label: t.label, description: t.description })));
  });

  app.get('/api/admin/pricing', auth.requireAdmin, (_req, res) => {
    res.json({
      ...priceSheet(),
      modelsInUse: { classify: modelFor('classify'), extract: modelFor('extract'), translate: modelFor('translate') },
      consensus: { mode: CONSENSUS_MODE, runs: CONSENSUS_RUNS },
      usdToInr: usdToInrRate(),
      maxRunInr: maxRunInr(),
      maxConcurrentRuns: maxConcurrentRuns(),
      retentionDays: retentionDays(),
    });
  });

  // Cost before processing: the page counts and sizes of the chosen files.
  app.post('/api/estimate', auth.requireUser, express.json({ limit: '10kb' }), (req, res) => {
    const files = req.body?.files;
    const valid = Array.isArray(files) && files.length > 0 && files.length <= 20 && files.every((f) =>
      f && (f.pages === null || f.pages === undefined || (Number.isInteger(f.pages) && f.pages > 0 && f.pages < 5000))
      && Number.isFinite(f.size) && f.size >= 0);
    if (!valid) return res.status(400).json({ error: 'Send up to 20 files with their page counts and sizes.' });
    return res.json({ ...costEstimator.estimate(files, estimateConfig()), maxRunInr: maxRunInr() });
  });

  app.use(createRunRoutes({
    manager: runs,
    auth,
    upload,
    safeUploadNames,
    budgetStopFor: (entry) => runs.budgetStop(entry),
    glossary: () => glossaryStore.list(),
    branding,
    keyStore,
    logger,
    translate,
    prepareFile,
    translateReport,
  }));

  // Old single-run links still work: they go to the user's latest run.
  app.get(['/review', '/files/:name', '/reports/:file'], auth.requireUser, async (req, res, next) => {
    try {
      const [latest] = await runs.list({ startedBy: req.user.username, limit: 1 });
      if (!latest) return res.status(404).send('No run yet.');
      return res.redirect(`/runs/${latest.id}${req.path}`);
    } catch (err) { return next(err); }
  });
  app.get('/history', auth.requireUser, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'history.html')));
  app.use(createBrandingRoutes({ branding, auth, logger }));
  app.use(createKeyRoutes({ keyStore, auth, logger }));

  // The legal-term glossary every translation uses: "English = Tamil" lines.
  app.get('/api/admin/glossary', auth.requireAdmin, (_req, res) => {
    res.json({ terms: glossaryStore.list() });
  });
  app.put('/api/admin/glossary', auth.requireAdmin, express.json({ limit: '64kb' }), (req, res) => {
    if (typeof req.body?.text !== 'string') return res.status(400).json({ error: 'Send the glossary as text.' });
    try {
      return res.json({ terms: glossaryStore.save(parseGlossaryText(req.body.text)) });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  });

  // Last-resort handler: log the detail here, never send it to the browser.
  app.use((err, _req, res, _next) => {
    logger.error('[server]', err);
    res.status(500).json({ error: 'Something went wrong on the server.' });
  });

  return app;
}

// Render sets RENDER=true on its instances, so a forgotten NODE_ENV can't
// silently drop the Secure cookie flag or fall back to a throwaway secret.
const isDeployed = () => process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
const MIN_SECRET_LENGTH = 32;

function sessionSecret() {
  const secret = process.env.SESSION_SECRET;
  if (secret && secret.length >= MIN_SECRET_LENGTH) return secret;
  if (isDeployed()) {
    throw new Error(`SESSION_SECRET must be set to a random string of at least ${MIN_SECRET_LENGTH} characters.`);
  }
  if (secret) console.warn(`[auth] SESSION_SECRET is shorter than ${MIN_SECRET_LENGTH} characters.`);
  if (secret) return secret;
  console.warn('[auth] SESSION_SECRET not set — using a random one; everyone is signed out on restart.');
  return crypto.randomBytes(32).toString('hex');
}

async function start() {
  const store = await createUserStore({
    databaseUrl: process.env.DATABASE_URL,
    filePath: path.join(__dirname, 'data', 'users.json'),
  });
  if (!process.env.DATABASE_URL) {
    console.warn('[auth] DATABASE_URL not set — users are stored in data/users.json (lost on hosts with an ephemeral disk).');
  }
  await ensureBootstrapAdmin(store, { username: process.env.ADMIN_USERNAME, password: process.env.ADMIN_PASSWORD });
  const runStore = await createRunStore({ databaseUrl: process.env.DATABASE_URL, dir: path.join(DATA_DIR, 'runs') });
  const manager = buildManager(runStore);
  await manager.recover();
  const sweep = () => manager.sweepUploads(retentionDays())
    .then((n) => { if (n) console.log(`[retention] deleted the scans of ${n} run(s) older than ${retentionDays()} days`); })
    .catch((err) => console.error('[retention]', err));
  await sweep();
  setInterval(sweep, 6 * 3600 * 1000).unref();
  // The firm profile shares the run store's Postgres pool when there is one.
  const branding = await createBrandingStore({ pool: runStore.pool || null, filePath: path.join(DATA_DIR, 'branding.json') });
  const secret = sessionSecret();
  // The firm's Gemini key from Settings; GEMINI_API_KEY in the environment is only a fallback.
  const keyStore = await createKeyStore({
    pool: runStore.pool || null,
    filePath: path.join(DATA_DIR, 'gemini-key.json'),
    secret: process.env.SETTINGS_SECRET || secret,
    verify: checkGeminiKey,
  });
  setApiKeyProvider(() => keyStore.current());
  const status = keyStore.status();
  console.log(`[gemini-key] using ${status.source === 'settings' ? 'the key saved in Settings' : status.source === 'environment' ? 'GEMINI_API_KEY from the environment' : 'no key — add one in Settings'}`);
  const app = createApp({ store, secret, secure: isDeployed(), manager, branding, keyStore });
  app.listen(PORT, () => {
    console.log(`Upload UI running at http://localhost:${PORT}`);
  });
}

if (require.main === module) {
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { createApp, safeUploadNames, buildManager };
