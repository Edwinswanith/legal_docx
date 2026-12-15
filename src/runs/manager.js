// Every run gets its own id and folder (output/runs/<id>/: uploads, extractions,
// reports, translations) and is saved to the run store, so runs survive a
// restart and several people can work at once. Up to `maxConcurrent` runs
// process in parallel; the rest wait in a queue.

const crypto = require('crypto');
const { keyProblem } = require('../gemini/key-problems');
const fs = require('fs');
const path = require('path');
const { createRunState } = require('../pipeline/run-state');
const { countPdfPages } = require('../pipeline/timings');
const { createTranslationJobs } = require('../translate/jobs');

const DAY_MS = 24 * 3600 * 1000;

/**
 * @param {{
 *   store: object, rootDir: string, timings: object, docTypeLabel: Function, usdToInr: number,
 *   processBatch: Function, maxConcurrent?: number, maxRunInr?: () => number|null,
 *   onRunFinished?: (snapshot: object) => void, logger?: Console, now?: () => Date
 * }} deps
 */
function createRunManager({
  store, rootDir, timings, docTypeLabel, usdToInr, processBatch,
  maxConcurrent = 2, maxRunInr = () => null, onRunFinished = () => {}, logger = console, now = () => new Date(),
}) {
  const live = new Map(); // id -> entry; active runs plus runs loaded since start
  const queue = [];
  let active = 0;

  const dirOf = (id) => path.join(rootDir, id);
  const uploadsDirOf = (id) => path.join(dirOf(id), 'uploads');

  function newEntry({ id, startedBy, startedAt, uploads }) {
    return {
      id,
      startedBy,
      startedAt,
      uploads, // [{ label, storedName }]
      uploadsDeletedAt: null,
      // Reviewer workbench: field corrections (audit list), documents marked
      // checked, and the report's status (draft → in_review → approved → issued).
      review: { corrections: [], approvals: {}, status: 'draft', statusBy: null, statusAt: null, statusHistory: [], rebuiltAt: null, needsRebuild: false },
      state: createRunState({ timings, docTypeLabel, usdToInr, now }),
      jobs: createTranslationJobs(),
    };
  }

  const recordOf = (e) => ({
    id: e.id,
    startedBy: e.startedBy,
    startedAt: e.startedAt,
    uploads: e.uploads,
    uploadsDeletedAt: e.uploadsDeletedAt,
    review: e.review,
    state: e.state.get(),
    usageEntries: e.state.usageEntries(),
    translations: e.jobs.list(),
  });

  async function persist(entry) {
    try {
      await store.save(recordOf(entry));
    } catch (err) {
      logger.error('[runs] could not save run', entry.id, err);
    }
  }

  function fromRecord(rec) {
    const entry = newEntry(rec);
    entry.uploadsDeletedAt = rec.uploadsDeletedAt || null;
    entry.review = { ...entry.review, ...(rec.review || {}) };
    entry.state.restore(rec.state, rec.usageEntries || []);
    entry.jobs.restore(rec.translations || []);
    return entry;
  }

  async function load(id) {
    if (live.has(id)) return live.get(id);
    const rec = await store.get(id);
    if (!rec) return null;
    const entry = fromRecord(rec);
    live.set(id, entry);
    return entry;
  }

  const budgetStop = (entry) => () => {
    const cap = maxRunInr();
    if (!cap) return null;
    const spent = entry.state.get().usage.inr;
    return spent >= cap ? `the run's budget of ₹${cap} was reached (₹${spent.toFixed(2)} spent)` : null;
  };

  async function processRun(entry) {
    entry.state.begin();
    await persist(entry);
    const files = entry.uploads.map((u) => ({ label: u.label, file: path.join(uploadsDirOf(entry.id), u.storedName) }));
    try {
      const { matters, unclassified } = await processBatch(files, {
        outputDir: dirOf(entry.id),
        shouldStop: budgetStop(entry),
        onProgress: (label, stage, extra) => entry.state.fileEvent(label, stage, extra),
        onUsage: (u) => entry.state.addUsage(u),
        onPhase: (name) => entry.state.phase(name),
      });
      entry.state.finish(matters, unclassified);
      onRunFinished(entry.state.get());
    } catch (err) {
      logger.error('[pipeline]', entry.id, err);
      entry.state.fail(keyProblem(err) || 'Something went wrong while preparing the report. Please try again.');
    }
    await persist(entry);
  }

  function pump() {
    while (active < maxConcurrent && queue.length) {
      const entry = live.get(queue.shift());
      active += 1;
      processRun(entry).finally(() => {
        active -= 1;
        pump();
      });
    }
  }

  return {
    rootDir,
    dirOf,
    uploadsDirOf,

    /** Save the files, queue the run, start it when a slot is free. */
    async submit({ files, startedBy }) {
      const id = crypto.randomUUID();
      fs.mkdirSync(uploadsDirOf(id), { recursive: true });
      files.forEach((f) => fs.writeFileSync(path.join(uploadsDirOf(id), f.storedName), f.buffer));
      const entry = newEntry({
        id,
        startedBy,
        startedAt: now().toISOString(),
        uploads: files.map((f) => ({ label: f.label, storedName: f.storedName })),
      });
      entry.state.start(files.map((f) => ({ label: f.label, pages: countPdfPages(f.buffer) })), startedBy, { queued: true });
      live.set(id, entry);
      queue.push(id);
      await persist(entry);
      pump();
      return id;
    },

    load,
    persist,
    budgetStop,

    /** What the page shows for a run: state, queue position, translations. */
    snapshot(entry, publicJobs) {
      const position = queue.indexOf(entry.id);
      return {
        id: entry.id,
        ...entry.state.get(),
        startedBy: entry.startedBy,
        queuePosition: position >= 0 ? position + 1 : null,
        uploadsDeletedAt: entry.uploadsDeletedAt,
        review: {
          status: entry.review.status,
          statusBy: entry.review.statusBy,
          statusAt: entry.review.statusAt,
          correctionCount: entry.review.corrections.length,
          approvedDocuments: Object.keys(entry.review.approvals).length,
          needsRebuild: entry.review.needsRebuild,
        },
        translations: publicJobs(entry.jobs),
      };
    },

    list: (opts) => store.list(opts),
    busy: () => ({ active, queued: queue.length }),

    /** Runs left "running" or "queued" by a crash or restart can't resume. */
    async recover() {
      for (const rec of await store.all()) {
        if (rec.state?.status === 'running' || rec.state?.status === 'queued') {
          const entry = fromRecord(rec);
          entry.state.fail('Interrupted by a server restart. Please upload the documents again.');
          await persist(entry);
        }
      }
    },

    /**
     * Delete the source scans of runs finished more than `days` ago (they
     * hold Aadhaar/PAN). Reports, review data and costs are kept.
     * @returns {Promise<number>} how many runs had scans deleted
     */
    async sweepUploads(days) {
      if (!(days > 0)) return 0;
      const cutoff = now().getTime() - days * DAY_MS;
      let swept = 0;
      for (const rec of await store.all()) {
        const finished = Date.parse(rec.state?.finishedAt || rec.startedAt);
        const settled = rec.state?.status === 'done' || rec.state?.status === 'error';
        const translating = (rec.translations || []).some((j) => j.status === 'running');
        if (rec.uploadsDeletedAt || !settled || translating || !(finished < cutoff)) continue;
        fs.rmSync(uploadsDirOf(rec.id), { recursive: true, force: true });
        const entry = live.get(rec.id) || fromRecord(rec);
        entry.uploadsDeletedAt = now().toISOString();
        await persist(entry);
        swept += 1;
      }
      return swept;
    },
  };
}

module.exports = { createRunManager };
