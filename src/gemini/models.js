// Which Gemini model each step uses. Exact model ids, not "-latest" aliases:
// an alias can move to a new model overnight, changing accuracy and price
// without anyone noticing. Change these deliberately, after re-running
//   node scripts/benchmark.js --models <current>,<candidate> --gold <dir>
// on the verified gold set. Each can be overridden with an env var.
//
// Choice of 15 Dec 2026 — benchmark on 5 hand-verified deeds (124 pages),
// share of verified facts found / share of produced facts correct:
//   3.1 Pro     read once 99.2% / 99.2%   ≈ ₹0.52 per page
//   3.8 Flash   read once 88.6% / 94.4%,  twice 98.5% / 93.5%   ≈ ₹0.24 per page (twice)
//   3.5 Flash-Lite read once 93.9% / 96.1%  (73% found on one sale deed)
// Flash's misses are mostly *wrong values* (PAN, survey no.), the costly kind
// in a legal report, so deeds stay on 3.1 Pro — the newest Pro model —
// read once (adaptive reading, see ingest.js), which halves the old cost.
//   classify  — a short call; the cheap, fast Flash model is plenty.
//   translate — Flash with thinking off; translation needs no reasoning.

const DEFAULTS = Object.freeze({
  classify: 'gemini-3.8-flash',
  extract: 'gemini-3.1-pro-preview',
  translate: 'gemini-3.8-flash',
});

const ENV_KEYS = Object.freeze({
  classify: 'GEMINI_CLASSIFY_MODEL',
  extract: 'GEMINI_EXTRACT_MODEL',
  translate: 'GEMINI_TRANSLATE_MODEL',
});

/** @param {'classify'|'extract'|'translate'} step */
function modelFor(step, env = process.env) {
  return env[ENV_KEYS[step]] || DEFAULTS[step];
}

module.exports = { modelFor, DEFAULTS };
