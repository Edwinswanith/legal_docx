// Reading the Legal Scrutiny Report in the app, and downloading it as PDF.
//
//   GET /runs/:id/reports/:matterId/view          the report viewer page
//   GET /api/runs/:id/reports/:matterId?lang=     the report as the viewer shows it (en | ta)
//   GET /runs/:id/reports/:matterId.pdf           English PDF
//   GET /runs/:id/reports/:matterId/tamil.pdf     Tamil PDF (once the Tamil report is prepared)
//
// The Word downloads stay where they were (runs/routes.js, translate/report-routes.js).
// Everything is built from the same report data, so screen, Word and PDF agree.

const path = require('path');
const express = require('express');
const { generateReportPdf } = require('../pipeline/generate-pdf');
const { ENGLISH_LABELS } = require('../pipeline/report-labels');
const { maskAadhaarInText } = require('../privacy/aadhaar');
const { MOVES } = require('../review/routes');
const { reportSource, loadTamil, MATTER_ID_RE } = require('./source');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const LANGS = new Set(['en', 'ta']);

function links(entry, matterId) {
  const base = `/runs/${entry.id}/reports/${encodeURIComponent(matterId)}`;
  return {
    view: `${base}/view`,
    docx: `${base}.docx`,
    pdf: `${base}.pdf`,
    tamilDocx: `${base}/tamil.docx`,
    tamilPdf: `${base}/tamil.pdf`,
    prepareTamil: `/api/runs/${entry.id}/reports/${encodeURIComponent(matterId)}/tamil`,
  };
}

const flagView = (f) => ({ severity: f.severity, code: f.code, title: maskAadhaarInText(f.title), detail: maskAadhaarInText(f.detail) });

/**
 * @param {{ manager: object, requireUser: Function, visibleRun: Function, logger?: Console }} deps
 */
function createReportRoutes({ manager, requireUser, visibleRun, logger = console }) {
  const router = express.Router();

  // The run and this matter's report, or an error response already sent.
  async function located(req, res, { json }) {
    const fail = (status, message) => { if (json) res.status(status).json({ error: message }); else res.status(status).send(message); return null; };
    if (!MATTER_ID_RE.test(req.params.matterId)) return fail(400, 'Bad report id.');
    const entry = await visibleRun(req);
    if (!entry) return fail(404, 'Report not found.');
    if (entry.state.get().status !== 'done') return fail(409, 'The report is ready once processing has finished.');
    const source = reportSource(manager, entry, req.params.matterId);
    return source ? { entry, source } : fail(404, 'Report not found.');
  }

  router.get('/runs/:id/reports/:matterId/view', requireUser, async (req, res, next) => {
    try {
      if (!(await located(req, res, { json: false }))) return undefined;
      return res.sendFile(path.join(PUBLIC_DIR, 'report.html'));
    } catch (err) {
      return next(err);
    }
  });

  router.get('/api/runs/:id/reports/:matterId', requireUser, async (req, res, next) => {
    try {
      const lang = LANGS.has(req.query.lang) ? req.query.lang : 'en';
      const found = await located(req, res, { json: true });
      if (!found) return undefined;
      const { entry, source } = found;
      const tamil = loadTamil(source);
      if (lang === 'ta' && !tamil) return res.status(404).json({ error: 'The Tamil report has not been prepared for this version yet.', tamilReady: false });
      const data = lang === 'ta' ? tamil : source.english;
      const status = entry.review?.status || 'draft';
      return res.json({
        matterId: req.params.matterId,
        lang,
        report: { ...data, labels: { ...ENGLISH_LABELS, ...(data.labels || {}) } },
        flags: (source.matter.redFlags || []).map(flagView),
        documents: source.matter.documents.map((d) => d.label),
        review: { status, statusBy: entry.review?.statusBy || null, statusAt: entry.review?.statusAt || null, needsRebuild: Boolean(entry.review?.needsRebuild) },
        allowedMoves: MOVES[status] || [],
        matters: (entry.state.get().matters || []).map((m) => m.matterId),
        tamilReady: Boolean(tamil),
        links: links(entry, req.params.matterId),
      });
    } catch (err) {
      return next(err);
    }
  });

  async function sendPdf(res, data, fileName) {
    const pdf = await generateReportPdf(data);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${fileName}"`);
    return res.send(pdf);
  }

  router.get('/runs/:id/reports/:matterId.pdf', requireUser, async (req, res, next) => {
    try {
      const found = await located(req, res, { json: false });
      if (!found) return undefined;
      return sendPdf(res, found.source.english, `Legal-Scrutiny-Report-${req.params.matterId}.pdf`);
    } catch (err) {
      logger.error('[report-pdf]', err);
      return next(err);
    }
  });

  router.get('/runs/:id/reports/:matterId/tamil.pdf', requireUser, async (req, res, next) => {
    try {
      const found = await located(req, res, { json: false });
      if (!found) return undefined;
      const tamil = loadTamil(found.source);
      if (!tamil) return res.status(404).send('Tamil report not prepared yet.');
      return sendPdf(res, tamil, `Legal-Scrutiny-Report-${req.params.matterId}-Tamil.pdf`);
    } catch (err) {
      logger.error('[report-pdf]', err);
      return next(err);
    }
  });

  return router;
}

module.exports = { createReportRoutes };
