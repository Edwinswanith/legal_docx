// Tamil Legal Scrutiny Report, per matter of a finished run.
//
//   POST /api/runs/:id/reports/:matterId/tamil   make it (or reuse it), returns { url }
//   GET  /runs/:id/reports/:matterId/tamil.docx  download it
//
// The file is named after a hash of the English report, so after a rebuild,
// a correction or approval the old translation is simply not found and a new
// one is made. One translation per run at a time.

const fs = require('fs');
const path = require('path');
const express = require('express');
const { createClient } = require('../gemini/client');
const { buildReportData } = require('../pipeline/report-data');
const { generateReportFile } = require('../pipeline/generate-report');
const { reviewForReport } = require('../review/routes');
const { tamilReportData, translateTexts, reportHash } = require('./report-translate');

const MATTER_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

/**
 * @param {{ manager: object, requireUser: Function, visibleRun: Function, budgetStopFor: Function,
 *           glossary: () => string[][], logger?: Console, translateReport?: Function }} deps
 *   translateReport(texts, opts) defaults to the Gemini call; tests pass a fake.
 */
function createReportTranslationRoutes({ manager, requireUser, visibleRun, budgetStopFor, glossary = () => [], logger = console, translateReport }) {
  const router = express.Router();
  const busy = new Set();
  const doTranslate = translateReport || ((texts, opts) => translateTexts(createClient(), texts, opts));

  // The matter's current English report data and where its Tamil file lives.
  function locate(entry, matterId) {
    const dir = manager.dirOf(entry.id);
    const matterPath = path.join(dir, `${matterId}.json`);
    if (!fs.existsSync(matterPath)) return null;
    const matter = JSON.parse(fs.readFileSync(matterPath, 'utf8'));
    const english = buildReportData(matter, { review: entry.review ? reviewForReport(entry.review) : null });
    return { english, file: path.join(dir, 'reports-ta', `${matterId}-${reportHash(english)}.docx`) };
  }

  const urlOf = (entry, matterId) => `/runs/${entry.id}/reports/${encodeURIComponent(matterId)}/tamil.docx`;

  router.post('/api/runs/:id/reports/:matterId/tamil', requireUser, async (req, res, next) => {
    try {
      const { matterId } = req.params;
      if (!MATTER_ID_RE.test(matterId)) return res.status(400).json({ error: 'Bad report id.' });
      const entry = await visibleRun(req);
      if (!entry) return res.status(404).json({ error: 'Run not found.' });
      if (entry.state.get().status !== 'done') return res.status(409).json({ error: 'The report is ready once processing has finished.' });
      const found = locate(entry, matterId);
      if (!found) return res.status(404).json({ error: 'Report not found.' });
      if (fs.existsSync(found.file)) return res.json({ ok: true, url: urlOf(entry, matterId), reused: true });
      if (busy.has(entry.id)) return res.status(409).json({ error: 'A Tamil report for this run is already being prepared — try again in a minute.' });
      const overBudget = budgetStopFor(entry)?.();
      if (overBudget) return res.status(409).json({ error: `Not translated: ${overBudget}.` });

      busy.add(entry.id);
      try {
        const tamil = await tamilReportData(found.english, (texts) => doTranslate(texts, {
          glossary: glossary(),
          onUsage: (u) => entry.state.addUsage({ ...u, label: `${matterId} report (Tamil)` }),
        }));
        fs.mkdirSync(path.dirname(found.file), { recursive: true });
        await generateReportFile(tamil, found.file);
      } finally {
        busy.delete(entry.id);
        await manager.persist(entry);
      }
      return res.json({ ok: true, url: urlOf(entry, matterId) });
    } catch (err) {
      logger.error('[report-translate]', err);
      return res.status(502).json({ error: 'The Tamil report could not be prepared. Please try again.' });
    }
  });

  router.get('/runs/:id/reports/:matterId/tamil.docx', requireUser, async (req, res, next) => {
    try {
      const { matterId } = req.params;
      if (!MATTER_ID_RE.test(matterId)) return res.status(400).send('Bad report id.');
      const entry = await visibleRun(req);
      const found = entry && locate(entry, matterId);
      if (!found || !fs.existsSync(found.file)) return res.status(404).send('Tamil report not prepared yet.');
      return res.download(found.file, `Legal-Scrutiny-Report-${matterId}-Tamil.docx`);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createReportTranslationRoutes };
