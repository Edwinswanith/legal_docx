// Reviewer workbench endpoints. A reviewer corrects extracted fields, marks
// each document as checked, rebuilds the report from the corrected data (no
// Gemini calls), and moves the report through draft → in review → approved
// → issued. Every correction and status change is kept with who and when.
//
//   GET  /api/runs/:id/documents                       fields, flags, corrections
//   PUT  /api/runs/:id/documents/:label/fields         { path, value }
//   POST /api/runs/:id/documents/:label/approve        { approved: true|false }
//   POST /api/runs/:id/rebuild
//   POST /api/runs/:id/review-status                   { status }
//   GET  /api/runs/:id/documents/:label/gold           admin: verified gold file

const fs = require('fs');
const path = require('path');
const express = require('express');
const { checkCorrection, applyCorrections, editableFields } = require('./corrections');
const { loadExtractionRecords } = require('../pipeline/matter');
const { writeOutputs } = require('../pipeline/run-batch');
const { projectCritical } = require('../eval/gold');
const { DOC_TYPES } = require('../registry/doc-types');
const { maskAadhaar } = require('../privacy/aadhaar');

const typeLabel = (id) => DOC_TYPES.find((t) => t.id === id)?.label || 'Unrecognised document';
// Aadhaar values are shown masked in the workbench too; a reviewer can still
// type a corrected number (compared against the scan).
const isAadhaarField = (p) => /aadhaar/i.test(p);
const shown = (p, v) => (isAadhaarField(p) && v ? maskAadhaar(v) : v);

const STATUSES = ['draft', 'in_review', 'approved', 'issued'];
// Allowed moves: forward one step, or back to draft before the report is issued.
const MOVES = {
  draft: ['in_review'],
  in_review: ['approved', 'draft'],
  approved: ['issued', 'draft'],
  issued: [],
};
const MAX_LABEL_LENGTH = 200;

const correctionsFor = (review, label) => review.corrections.filter((c) => c.label === label);

/** Report-note view of the review (see report-data.js reviewNote). */
const reviewForReport = (review) => ({
  status: review.status,
  statusBy: review.statusBy,
  statusAt: review.statusAt,
  correctionCount: review.corrections.length,
});

function documentView(record, review) {
  const corrections = correctionsFor(review, record.label);
  const original = record.extraction;
  const corrected = original ? applyCorrections(original, corrections) : null;
  const disagreements = new Set((record.consensus?.disagreements || []).map((d) => d.path));
  const warnings = [...(record.validation?.errors || []), ...(record.validation?.warnings || [])];
  const citations = original?.citations || [];
  const fields = original ? editableFields(original).map(({ path: p, value }) => {
    const latest = [...corrections].reverse().find((c) => c.path === p);
    const cites = citations.filter((c) => c.field === p || String(c.field || '').startsWith(`${p}.`)).map((c) => c.page).filter(Boolean);
    return {
      path: p,
      original: shown(p, value),
      value: shown(p, latest ? latest.value : value),
      masked: isAadhaarField(p),
      corrected: Boolean(latest),
      flagged: disagreements.has(p) || [...disagreements].some((d) => p.startsWith(`${d}.`)) || warnings.some((w) => w.includes(p)),
      pages: [...new Set(cites)],
    };
  }) : [];
  return {
    label: record.label,
    fileName: path.basename(record.sourceFile || ''),
    documentType: record.classification?.documentType ? typeLabel(record.classification.documentType) : null,
    confidence: record.classification?.confidence || null,
    needsReview: Boolean(record.needsReview),
    warnings,
    secondReadingReasons: record.consensus?.secondReadingReasons || [],
    approved: review.approvals[record.label] || null,
    fields,
    hasExtraction: Boolean(corrected),
  };
}

/**
 * @param {{ manager: object, auth: object, logger?: Console }} deps
 * `visibleRun(req)` is passed in so access rules stay in one place (runs/routes.js).
 */
function createReviewRoutes({ manager, auth, visibleRun, logger = console }) {
  const router = express.Router();
  const { requireUser, requireAdmin } = auth;

  const recordsOf = (entry) => {
    const dir = path.join(manager.dirOf(entry.id), 'extractions');
    return fs.existsSync(dir) ? loadExtractionRecords(dir) : [];
  };

  // The run, ready for review: it must exist, be visible and have finished.
  async function reviewableRun(req, res) {
    const entry = await visibleRun(req);
    if (!entry) { res.status(404).json({ error: 'Run not found.' }); return null; }
    if (entry.state.get().status !== 'done') { res.status(409).json({ error: 'The run is still processing.' }); return null; }
    return entry;
  }

  const findRecord = (entry, label) => (typeof label === 'string' && label.length <= MAX_LABEL_LENGTH
    ? recordsOf(entry).find((r) => r.label === label) || null : null);

  const setReview = (entry, changes) => {
    entry.review = { ...entry.review, ...changes };
  };

  async function rebuild(entry) {
    const records = recordsOf(entry).map((r) => (r.extraction
      ? { ...r, extraction: applyCorrections(r.extraction, correctionsFor(entry.review, r.label)) }
      : r));
    const { matters, unclassified } = await writeOutputs(records, manager.dirOf(entry.id), { review: reviewForReport(entry.review) });
    entry.state.replaceResults(matters, unclassified);
    setReview(entry, { needsRebuild: false, rebuiltAt: new Date().toISOString() });
  }

  router.get('/api/runs/:id/documents', requireUser, async (req, res, next) => {
    try {
      const entry = await reviewableRun(req, res);
      if (!entry) return undefined;
      return res.json({
        review: { ...entry.review, corrections: undefined, correctionCount: entry.review.corrections.length },
        allowedMoves: MOVES[entry.review.status],
        documents: recordsOf(entry).map((r) => documentView(r, entry.review)),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.put('/api/runs/:id/documents/:label/fields', requireUser, express.json({ limit: '16kb' }), async (req, res, next) => {
    try {
      const entry = await reviewableRun(req, res);
      if (!entry) return undefined;
      if (['approved', 'issued'].includes(entry.review.status)) {
        return res.status(409).json({ error: 'The report is approved — move it back to draft to make changes.' });
      }
      const record = findRecord(entry, req.params.label);
      if (!record?.extraction) return res.status(404).json({ error: 'Document not found.' });
      const { path: fieldPath, value } = req.body || {};
      const corrected = applyCorrections(record.extraction, correctionsFor(entry.review, record.label));
      const check = checkCorrection(corrected, fieldPath, value);
      if (!check.ok) return res.status(400).json({ error: check.error });
      const correction = {
        label: record.label,
        path: fieldPath,
        value: value === '' ? null : value,
        previous: check.original,
        by: req.user.username,
        at: new Date().toISOString(),
      };
      // An edited document needs checking again.
      const { [record.label]: _dropped, ...approvals } = entry.review.approvals;
      setReview(entry, { corrections: [...entry.review.corrections, correction], approvals, needsRebuild: true });
      await manager.persist(entry);
      return res.json({ ok: true, correction });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/api/runs/:id/documents/:label/approve', requireUser, express.json({ limit: '1kb' }), async (req, res, next) => {
    try {
      const entry = await reviewableRun(req, res);
      if (!entry) return undefined;
      if (['approved', 'issued'].includes(entry.review.status)) {
        return res.status(409).json({ error: 'The report is approved — move it back to draft to make changes.' });
      }
      const record = findRecord(entry, req.params.label);
      if (!record) return res.status(404).json({ error: 'Document not found.' });
      const { [record.label]: _old, ...rest } = entry.review.approvals;
      const approvals = req.body?.approved === false ? rest : { ...rest, [record.label]: { by: req.user.username, at: new Date().toISOString() } };
      setReview(entry, { approvals });
      await manager.persist(entry);
      return res.json({ ok: true, approved: approvals[record.label] || null });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/api/runs/:id/rebuild', requireUser, async (req, res, next) => {
    try {
      const entry = await reviewableRun(req, res);
      if (!entry) return undefined;
      if (entry.review.status === 'issued') return res.status(409).json({ error: 'An issued report cannot be rebuilt.' });
      await rebuild(entry);
      await manager.persist(entry);
      return res.json({ ok: true, matters: entry.state.get().matters });
    } catch (err) {
      logger.error('[rebuild]', err);
      return next(err);
    }
  });

  router.post('/api/runs/:id/review-status', requireUser, express.json({ limit: '1kb' }), async (req, res, next) => {
    try {
      const entry = await reviewableRun(req, res);
      if (!entry) return undefined;
      const to = req.body?.status;
      if (!STATUSES.includes(to) || !MOVES[entry.review.status].includes(to)) {
        return res.status(409).json({ error: `The report can't move from ${entry.review.status.replace('_', ' ')} to ${String(to).replace('_', ' ')}.` });
      }
      if (to === 'approved') {
        const unchecked = recordsOf(entry).filter((r) => r.extraction && !entry.review.approvals[r.label]).map((r) => r.label);
        if (unchecked.length) return res.status(409).json({ error: `Mark every document as checked first: ${unchecked.join(', ')}.` });
      }
      const change = { from: entry.review.status, to, by: req.user.username, at: new Date().toISOString() };
      setReview(entry, { status: to, statusBy: change.by, statusAt: change.at, statusHistory: [...entry.review.statusHistory, change] });
      // The report's notes follow the status (draft notice vs. approval), so
      // rebuild whenever that changes — and to apply any pending corrections.
      if (to === 'approved' || to === 'draft' || entry.review.needsRebuild) await rebuild(entry);
      await manager.persist(entry);
      return res.json({ ok: true, review: { status: to, statusBy: change.by, statusAt: change.at } });
    } catch (err) {
      return next(err);
    }
  });

  // A checked, corrected document as a verified gold file for the benchmark.
  router.get('/api/runs/:id/documents/:label/gold', requireAdmin, async (req, res, next) => {
    try {
      const entry = await reviewableRun(req, res);
      if (!entry) return undefined;
      const record = findRecord(entry, req.params.label);
      if (!record?.extraction) return res.status(404).json({ error: 'Document not found.' });
      const approval = entry.review.approvals[record.label];
      if (!approval) return res.status(409).json({ error: 'Mark the document as checked before exporting it to the gold set.' });
      const gold = {
        _verified: true,
        _verifiedBy: approval.by,
        _verifiedAt: approval.at,
        _source: record.sourceFile,
        ...projectCritical(applyCorrections(record.extraction, correctionsFor(entry.review, record.label))),
      };
      const name = `${record.label.replace(/[^A-Za-z0-9-_ ]/g, '').trim().replace(/\s+/g, '-') || 'document'}.json`;
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      return res.json(gold);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createReviewRoutes, documentView, reviewForReport, MOVES };
