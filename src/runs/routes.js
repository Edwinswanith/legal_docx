// Run endpoints. Users see their own runs; admins see everyone's.
//
//   POST /api/runs                 upload files, returns { id }  (POST /api/run is an alias)
//   GET  /api/runs                 history: newest first
//   GET  /api/runs/spend           admin: cost per user per month
//   GET  /api/runs/:id             one run's live state
//   GET  /api/status               the signed-in user's latest run (for the intake page)
//   GET  /runs/:id/review          reviewer page
//   GET  /runs/:id/files/:name     an uploaded scan (the review page links pages of it)
//   GET  /runs/:id/reports/:m.docx a generated report (Tamil version: translate/report-routes.js;
//                                  viewer and PDF: report/routes.js)
//   GET  /runs/:id/workbench       reviewer workbench (corrections, sign-off) — see review/routes.js

const fs = require('fs');
const path = require('path');
const express = require('express');
const { createTranslationRoutes, publicJobs } = require('../translate/routes');
const { createReviewRoutes } = require('../review/routes');
const { createReportTranslationRoutes } = require('../translate/report-routes');
const { createReportRoutes } = require('../report/routes');
const { runLimit, translationLimit } = require('../auth/user-limit');

const MATTER_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const RUN_ID_RE = /^[a-f0-9-]{36}$/;
const MAX_LIST = 200;

const canSee = (entry, user) => user.role === 'admin' || entry.startedBy === user.username;

/** Cost per user per calendar month, newest month first. */
function spendByMonth(summaries) {
  const rows = new Map();
  summaries.forEach((s) => {
    const month = String(s.startedAt).slice(0, 7);
    const key = `${month}|${s.startedBy}`;
    const row = rows.get(key) || { month, user: s.startedBy, runs: 0, documents: 0, inr: 0 };
    rows.set(key, { ...row, runs: row.runs + 1, documents: row.documents + s.documentCount, inr: row.inr + s.inr });
  });
  return [...rows.values()].sort((a, b) => b.month.localeCompare(a.month) || b.inr - a.inr);
}

/**
 * @param {{ manager: object, auth: object, upload: object, safeUploadNames: Function, budgetStopFor: Function,
 *           glossary: () => string[][], logger?: Console, translate?: Function, prepareFile?: Function }} deps
 */
function createRunRoutes({ manager, auth, upload, safeUploadNames, budgetStopFor, glossary, logger = console, translate, prepareFile, translateReport }) {
  const router = express.Router();
  const { requireUser, requireAdmin } = auth;

  // The run behind :id, if this user may see it.
  async function visibleRun(req) {
    if (!RUN_ID_RE.test(req.params.id)) return null;
    const entry = await manager.load(req.params.id);
    return entry && canSee(entry, req.user) ? entry : null;
  }

  async function startRun(req, res, next) {
    try {
      if (!req.files?.length) return res.status(400).json({ error: 'No files uploaded.' });
      const id = await manager.submit({ files: safeUploadNames(req.files), startedBy: req.user.username });
      return res.json({ ok: true, id });
    } catch (err) {
      logger.error('[upload]', err);
      return next(err);
    }
  }
  const uploadsPerUser = runLimit();
  router.post('/api/runs', requireUser, uploadsPerUser, upload.array('files', 20), startRun);
  router.post('/api/run', requireUser, uploadsPerUser, upload.array('files', 20), startRun);
  // Gemini-spending translation endpoints share one per-user budget.
  router.post(['/api/runs/:id/translate', '/api/runs/:id/reports/:matterId/tamil'], requireUser, translationLimit());

  router.get('/api/runs', requireUser, async (req, res, next) => {
    try {
      const limit = Math.min(MAX_LIST, Math.max(1, Number(req.query.limit) || 50));
      const mineOnly = req.user.role !== 'admin' || req.query.mine === '1';
      return res.json({ runs: await manager.list({ startedBy: mineOnly ? req.user.username : null, limit }), busy: manager.busy() });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/api/runs/spend', requireAdmin, async (_req, res, next) => {
    try {
      return res.json({ months: spendByMonth(await manager.list({ limit: 100000 })) });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/api/runs/:id', requireUser, async (req, res, next) => {
    try {
      const entry = await visibleRun(req);
      if (!entry) return res.status(404).json({ error: 'Run not found.' });
      return res.json(manager.snapshot(entry, publicJobs));
    } catch (err) {
      return next(err);
    }
  });

  router.get('/api/status', requireUser, async (req, res, next) => {
    try {
      const [latest] = await manager.list({ startedBy: req.user.username, limit: 1 });
      if (!latest) return res.json({ status: 'idle', files: [], translations: [] });
      return res.json(manager.snapshot(await manager.load(latest.id), publicJobs));
    } catch (err) {
      return next(err);
    }
  });

  router.get('/runs/:id/review', requireUser, async (req, res, next) => {
    try {
      const entry = await visibleRun(req);
      const reviewPath = entry && path.join(manager.dirOf(entry.id), 'matter-review.html');
      if (!reviewPath || !fs.existsSync(reviewPath)) return res.status(404).send('No review available for this run.');
      return res.sendFile(reviewPath);
    } catch (err) {
      return next(err);
    }
  });

  // basename() keeps the path inside the run's uploads folder.
  router.get('/runs/:id/files/:name', requireUser, async (req, res, next) => {
    try {
      const entry = await visibleRun(req);
      const filePath = entry && path.join(manager.uploadsDirOf(entry.id), path.basename(req.params.name));
      if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('File not found.');
      return res.type('application/pdf').sendFile(filePath);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/runs/:id/reports/:matterId.docx', requireUser, async (req, res, next) => {
    try {
      if (!MATTER_ID_RE.test(req.params.matterId)) return res.status(400).send('Bad report id.');
      const entry = await visibleRun(req);
      const name = `Legal-Scrutiny-Report-${req.params.matterId}.docx`;
      const reportPath = entry && path.join(manager.dirOf(entry.id), name);
      if (!reportPath || !fs.existsSync(reportPath)) return res.status(404).send('Report not found.');
      return res.download(reportPath, name);
    } catch (err) {
      return next(err);
    }
  });

  router.use(createReviewRoutes({ manager, auth, visibleRun, logger }));
  router.use(createReportRoutes({ manager, requireUser, visibleRun, logger }));
  router.use(createReportTranslationRoutes({ manager, requireUser, visibleRun, budgetStopFor, glossary, logger, translateReport }));

  router.get('/runs/:id/workbench', requireUser, async (req, res, next) => {
    try {
      if (!(await visibleRun(req))) return res.status(404).send('Run not found.');
      return res.sendFile(path.join(__dirname, '..', '..', 'public', 'workbench.html'));
    } catch (err) {
      return next(err);
    }
  });

  router.use(createTranslationRoutes({
    requireUser,
    logger,
    glossary,
    translate,
    prepareFile,
    resolveRun: async (req) => {
      const entry = await visibleRun(req);
      if (!entry) return null;
      return {
        run: entry.state,
        jobs: entry.jobs,
        uploads: entry.uploads.map((u) => ({ label: u.label, file: path.join(manager.uploadsDirOf(entry.id), u.storedName) })),
        outputDir: path.join(manager.dirOf(entry.id), 'translations'),
        budgetStop: budgetStopFor(entry),
        onChange: () => manager.persist(entry),
      };
    },
  }));

  return router;
}

module.exports = { createRunRoutes, spendByMonth, canSee };
