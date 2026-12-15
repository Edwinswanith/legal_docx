// Reading the Legal Scrutiny Report in the app, and downloading it as PDF.
//
//   GET /runs/:id/reports/:matterId/view          the report viewer page
//   GET /api/runs/:id/reports/:matterId?lang=     the report as the viewer shows it (en | ta)
//   GET /runs/:id/reports/:matterId.docx          English Word file
//   GET /runs/:id/reports/:matterId.pdf           English PDF
//   GET /runs/:id/reports/:matterId/tamil.docx    Tamil Word file (once the Tamil report is prepared)
//   GET /runs/:id/reports/:matterId/tamil.pdf     Tamil PDF
//
// Every download is built when asked for, from the same report data as the
// screen and with the firm's current letterhead (branding/store.js), so a new
// logo or company name applies to old runs' reports too.

const path = require('path');
const express = require('express');
const { generateReportPdf } = require('../pipeline/generate-pdf');
const { generateReportBuffer } = require('../pipeline/generate-report');
const { publicProfile } = require('../branding/routes');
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
 * @param {{ manager: object, requireUser: Function, visibleRun: Function, branding: { get: Function }, logger?: Console }} deps
 */
function createReportRoutes({ manager, requireUser, visibleRun, branding, logger = console }) {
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
        branding: publicProfile(branding.get()),
        links: links(entry, req.params.matterId),
      });
    } catch (err) {
      return next(err);
    }
  });

  const FORMATS = {
    pdf: { build: generateReportPdf, type: 'application/pdf' },
    docx: { build: generateReportBuffer, type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  };

  // One handler per format and language; matterId is checked by located().
  function download(format, tamil) {
    return async (req, res, next) => {
      try {
        const found = await located(req, res, { json: false });
        if (!found) return undefined;
        const data = tamil ? loadTamil(found.source) : found.source.english;
        if (!data) return res.status(404).send('Tamil report not prepared yet — open the report and choose தமிழ் to prepare it.');
        const file = await FORMATS[format].build(data, { branding: branding.get() });
        res.set('Content-Type', FORMATS[format].type);
        res.set('Content-Disposition', `attachment; filename="Legal-Scrutiny-Report-${req.params.matterId}${tamil ? '-Tamil' : ''}.${format}"`);
        return res.send(file);
      } catch (err) {
        logger.error(`[report-${format}]`, err);
        return next(err);
      }
    };
  }

  router.get('/runs/:id/reports/:matterId.docx', requireUser, download('docx', false));
  router.get('/runs/:id/reports/:matterId.pdf', requireUser, download('pdf', false));
  router.get('/runs/:id/reports/:matterId/tamil.docx', requireUser, download('docx', true));
  router.get('/runs/:id/reports/:matterId/tamil.pdf', requireUser, download('pdf', true));

  return router;
}

module.exports = { createReportRoutes };
