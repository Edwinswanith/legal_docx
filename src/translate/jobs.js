// Live state of translation jobs for the current run, as the intake page
// sees them. One job per (document, direction). Same rules as run-state.js:
// every update replaces the state; callers get copies, never the live object.

const jobId = (label, direction) => `${label}__${direction}`;

function createTranslationJobs({ now = () => new Date() } = {}) {
  let jobs = [];

  const iso = () => now().toISOString();
  const update = (id, fn) => {
    jobs = jobs.map((j) => (j.id === id ? fn(j) : j));
  };

  return {
    list: () => structuredClone(jobs),
    get: (id) => structuredClone(jobs.find((j) => j.id === id) || null),
    isRunning: () => jobs.some((j) => j.status === 'running'),
    clear() {
      jobs = [];
    },

    // Saved jobs after a restart; one that was mid-translation can't resume.
    restore(saved = []) {
      jobs = structuredClone(saved).map((j) => (j.status === 'running'
        ? { ...j, status: 'error', finishedAt: iso(), error: 'Interrupted by a server restart. Please translate again.' }
        : j));
    },

    start({ label, direction, startedBy }) {
      const id = jobId(label, direction);
      const job = {
        id,
        label,
        direction,
        status: 'running',
        startedBy,
        startedAt: iso(),
        finishedAt: null,
        chunksDone: 0,
        chunksTotal: null,
        fileName: null,
        missingPages: [],
        error: null,
      };
      jobs = [...jobs.filter((j) => j.id !== id), job];
      return id;
    },

    progress(id, { done, total }) {
      update(id, (j) => ({ ...j, chunksDone: done, chunksTotal: total }));
    },

    finish(id, { fileName, missingPages }) {
      update(id, (j) => ({ ...j, status: 'done', finishedAt: iso(), fileName, missingPages }));
    },

    fail(id, message) {
      update(id, (j) => ({ ...j, status: 'error', finishedAt: iso(), error: message }));
    },
  };
}

module.exports = { createTranslationJobs, jobId };
