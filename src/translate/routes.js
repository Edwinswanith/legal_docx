// Translation endpoints, per run. A translation is asked for one finished
// document at a time and runs in the background; the page polls the run's
// status, which lists the jobs, and downloads the .docx when it's done.
//
//   POST /api/runs/:id/translate        { label, direction }
//   GET  /runs/:id/translations/:key.docx

const crypto = require('crypto');
const { keyProblem } = require('../gemini/key-problems');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { createClient, uploadDocument } = require('../gemini/client');
const { translateDocument, isDirection, DIRECTIONS } = require('./translate');
const { writeTranslationDocx } = require('./translation-docx');
const { jobId } = require('./jobs');

const MAX_LABEL_LENGTH = 200;
const KEY_RE = /^[a-f0-9]{16}$/;

const fileKey = (id) => crypto.createHash('sha256').update(id).digest('hex').slice(0, 16);

/**
 * @param {{
 *   resolveRun: (req) => Promise<null | { run: object, jobs: object, uploads: {label:string,file:string}[], outputDir: string, budgetStop?: () => string|null, onChange?: () => void }>,
 *   requireUser: Function, logger?: Console, translate?: Function, prepareFile?: Function, glossary?: () => string[][]
 * }} deps  resolveRun returns null when the run doesn't exist or the user may not see it.
 *   translate/prepareFile default to the real Gemini calls; tests pass fakes.
 */
function createTranslationRoutes({ resolveRun, requireUser, logger = console, translate, prepareFile, glossary = () => [] }) {
  const router = express.Router();
  const doPrepare = prepareFile || ((filePath) => {
    const ai = createClient();
    return uploadDocument(ai, filePath).then((file) => ({ ai, file }));
  });
  const doTranslate = translate || ((ai, file, opts) => translateDocument(ai, file, opts));

  async function runJob(ctx, id, { label, direction, filePath, pageCount }) {
    const { run, jobs, outputDir, onChange = () => {} } = ctx;
    try {
      const { ai, file } = await doPrepare(filePath);
      const result = await doTranslate(ai, file, {
        direction,
        pageCount,
        onUsage: (entry) => run.addUsage({ ...entry, label }),
        onChunk: (p) => jobs.progress(id, p),
        glossary: glossary(),
      });
      const fileName = `${fileKey(id)}.docx`;
      fs.mkdirSync(outputDir, { recursive: true });
      await writeTranslationDocx({ ...result, label, generatedAt: new Date().toISOString() }, path.join(outputDir, fileName));
      jobs.finish(id, { fileName, missingPages: result.missingPages });
    } catch (err) {
      logger.error('[translate]', err);
      jobs.fail(id, keyProblem(err) || 'The translation could not be completed. Please try again.');
    }
    onChange();
  }

  router.post('/api/runs/:id/translate', requireUser, express.json({ limit: '10kb' }), async (req, res, next) => {
    try {
      const { label, direction } = req.body || {};
      if (typeof label !== 'string' || !label || label.length > MAX_LABEL_LENGTH || !isDirection(direction)) {
        return res.status(400).json({ error: 'Choose a document and a translation direction.' });
      }
      const ctx = await resolveRun(req);
      if (!ctx) return res.status(404).json({ error: 'Run not found.' });
      const state = ctx.run.get();
      if (state.status !== 'done') {
        return res.status(409).json({ error: 'Documents can be translated once processing has finished.' });
      }
      const fileState = state.files.find((f) => f.label === label);
      const upload = ctx.uploads.find((u) => u.label === label);
      if (!fileState || !upload) return res.status(404).json({ error: 'That document is not part of this run.' });
      if (fileState.stage !== 'done') {
        return res.status(409).json({ error: 'This document could not be read, so it cannot be translated.' });
      }
      if (!fs.existsSync(upload.file)) {
        return res.status(410).json({ error: 'The scan has been deleted under the retention policy, so it cannot be translated.' });
      }
      if (ctx.jobs.isRunning()) {
        return res.status(409).json({ error: 'Another translation of this run is in progress — wait for it to finish.' });
      }
      const overBudget = ctx.budgetStop?.();
      if (overBudget) return res.status(409).json({ error: `Not translated: ${overBudget}.` });
      const id = ctx.jobs.start({ label, direction, startedBy: req.user.username });
      ctx.onChange?.();
      runJob(ctx, id, { label, direction, filePath: upload.file, pageCount: fileState.pages }); // fire and forget
      return res.status(202).json({ ok: true, id: fileKey(id) });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/runs/:id/translations/:key.docx', requireUser, async (req, res, next) => {
    try {
      if (!KEY_RE.test(req.params.key)) return res.status(400).send('Bad translation id.');
      const ctx = await resolveRun(req);
      if (!ctx) return res.status(404).send('Translation not found.');
      const job = ctx.jobs.list().find((j) => fileKey(j.id) === req.params.key && j.status === 'done');
      const filePath = job && path.join(ctx.outputDir, job.fileName);
      if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('Translation not found.');
      const suffix = DIRECTIONS[job.direction].label.replace(' → ', ' to ');
      return res.download(filePath, `${job.label} - Translation (${suffix}).docx`);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

// The jobs as the page sees them: download key instead of the internal id.
const publicJobs = (jobs) =>
  jobs.list().map(({ id, fileName, ...j }) => ({ ...j, key: fileKey(id), directionLabel: DIRECTIONS[j.direction].label }));

module.exports = { createTranslationRoutes, publicJobs, fileKey, jobId };
