// Tamil Legal Scrutiny Report, per matter of a finished run.
//
//   POST /api/runs/:id/reports/:matterId/tamil   make it (or reuse it), returns { url }
//
// Saves the translated report text; the Word and PDF downloads are built from
// it on request (report/routes.js). The file is named after a hash of the
// English report, so after a rebuild, a correction or approval the old
// translation is simply not found and a new one is made. One translation per
// run at a time.

const fs = require('fs');
const { keyProblem } = require('../gemini/key-problems');
const path = require('path');
const express = require('express');
const { createClient } = require('../gemini/client');
const { tamilReportData, translateTexts } = require('./report-translate');
const { reportSource, MATTER_ID_RE } = require('../report/source');

/**
 * @param {{ manager: object, requireUser: Function, visibleRun: Function, budgetStopFor: Function,
 *           glossary: () => string[][], logger?: Console, translateReport?: Function }} deps
 *   translateReport(texts, opts) defaults to the Gemini call; tests pass a fake.
 */
function createReportTranslationRoutes({ manager, requireUser, visibleRun, budgetStopFor, glossary = () => [], logger = console, translateReport }) {
  const router = express.Router();
  const busy = new Set();
  const doTranslate = translateReport || ((texts, opts) => translateTexts(createClient(), texts, opts));

  // The matter's current English report data and where its Tamil files live.
  function locate(entry, matterId) {
    const source = reportSource(manager, entry, matterId);
    return source && { english: source.english, json: `${source.tamilBase}.json` };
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
      if (fs.existsSync(found.json)) return res.json({ ok: true, url: urlOf(entry, matterId), reused: true });
      if (busy.has(entry.id)) return res.status(409).json({ error: 'A Tamil report for this run is already being prepared — try again in a minute.' });
      const overBudget = budgetStopFor(entry)?.();
      if (overBudget) return res.status(409).json({ error: `Not translated: ${overBudget}.` });

      busy.add(entry.id);
      try {
        const tamil = await tamilReportData(found.english, (texts) => doTranslate(texts, {
          glossary: glossary(),
          onUsage: (u) => entry.state.addUsage({ ...u, label: `${matterId} report (Tamil)` }),
        }));
        // The viewer, the Word file and the PDF are all built from this.
        fs.mkdirSync(path.dirname(found.json), { recursive: true });
        fs.writeFileSync(found.json, JSON.stringify(tamil));
      } finally {
        busy.delete(entry.id);
        await manager.persist(entry);
      }
      return res.json({ ok: true, url: urlOf(entry, matterId) });
    } catch (err) {
      logger.error('[report-translate]', err);
      return res.status(502).json({ error: keyProblem(err) || 'The Tamil report could not be prepared. Please try again.' });
    }
  });

  return router;
}

module.exports = { createReportTranslationRoutes };
