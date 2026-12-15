// Translation endpoints. A translation is asked for one finished document at
// a time and runs in the background like the main run; the page polls
// /api/status, which lists the jobs, and downloads the .docx when it's done.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { createClient, uploadDocument } = require('../gemini/client');
const { translateDocument, isDirection, DIRECTIONS } = require('./translate');
const { writeTranslationDocx } = require('./translation-docx');
const { jobId } = require('./jobs');

const MAX_LABEL_LENGTH = 200;
const JOB_ID_RE = /^[a-f0-9]{16}$/;

const fileKey = (id) => crypto.createHash('sha256').update(id).digest('hex').slice(0, 16);

/**
 * @param {{ run: object, jobs: object, uploads: () => {label:string,file:string}[], outputDir: string, requireUser: Function, logger?: Console, translate?: Function, prepareFile?: Function, budgetStop?: () => string|null }} deps
 *   translate/prepareFile default to the real Gemini calls; tests pass fakes.
 */
function createTranslationRoutes({ run, jobs, uploads, outputDir, requireUser, logger = console, translate, prepareFile, budgetStop = () => null, glossary = () => [] }) {
  const router = express.Router();
  const doPrepare = prepareFile || ((filePath) => {
    const ai = createClient();
    return uploadDocument(ai, filePath).then((file) => ({ ai, file }));
  });
  const doTranslate = translate || ((ai, file, opts) => translateDocument(ai, file, opts));

  async function runJob(id, { label, direction, filePath, pageCount }) {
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
      jobs.fail(id, 'The translation could not be completed. Please try again.');
    }
  }

  router.post('/api/translate', requireUser, express.json({ limit: '10kb' }), (req, res) => {
    const { label, direction } = req.body || {};
    if (typeof label !== 'string' || !label || label.length > MAX_LABEL_LENGTH || !isDirection(direction)) {
      return res.status(400).json({ error: 'Choose a document and a translation direction.' });
    }
    const state = run.get();
    if (state.status !== 'done') {
      return res.status(409).json({ error: 'Documents can be translated once processing has finished.' });
    }
    const fileState = state.files.find((f) => f.label === label);
    const upload = uploads().find((u) => u.label === label);
    if (!fileState || !upload) return res.status(404).json({ error: 'That document is not part of the current run.' });
    if (fileState.stage !== 'done') {
      return res.status(409).json({ error: 'This document could not be read, so it cannot be translated.' });
    }
    if (jobs.isRunning()) {
      return res.status(409).json({ error: 'Another translation is in progress — wait for it to finish.' });
    }
    const overBudget = budgetStop();
    if (overBudget) return res.status(409).json({ error: `Not translated: ${overBudget}.` });
    const id = jobs.start({ label, direction, startedBy: req.user.username });
    runJob(id, { label, direction, filePath: upload.file, pageCount: fileState.pages }); // fire and forget
    return res.status(202).json({ ok: true, id: fileKey(id) });
  });

  router.get('/translations/:key.docx', requireUser, (req, res) => {
    if (!JOB_ID_RE.test(req.params.key)) return res.status(400).send('Bad translation id.');
    const job = jobs.list().find((j) => fileKey(j.id) === req.params.key && j.status === 'done');
    if (!job) return res.status(404).send('Translation not found.');
    const filePath = path.join(outputDir, job.fileName);
    if (!fs.existsSync(filePath)) return res.status(404).send('Translation not found.');
    const suffix = DIRECTIONS[job.direction].label.replace(' → ', ' to ');
    return res.download(filePath, `${job.label} - Translation (${suffix}).docx`);
  });

  return router;
}

// The jobs as the page sees them: download key instead of the internal id.
const publicJobs = (jobs) =>
  jobs.list().map(({ id, fileName, ...j }) => ({ ...j, key: fileKey(id), directionLabel: DIRECTIONS[j.direction].label }));

module.exports = { createTranslationRoutes, publicJobs, fileKey, jobId };
