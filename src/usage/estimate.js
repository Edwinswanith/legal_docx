// Cost estimate before a run, from page counts. Built from the price table
// and token counts measured on real deeds (15 Dec 2026), times a correction
// factor learned from each finished run — the same approach timings.js uses
// for durations. Shown as a range: a deed's text density varies a lot.

const fs = require('fs');
const path = require('path');
const { priceCall } = require('./pricing');

// Measured on the sample deeds: the scan costs ~564 input tokens per page per
// call; classification answers in ~350 tokens; a reading (extraction) call
// writes ~6,500 output + thinking tokens regardless of length.
const INPUT_TOKENS_PER_PAGE = 564;
const CLASSIFY_OUTPUT_TOKENS = 350;
const EXTRACT_OUTPUT_TOKENS = 6500;
// Bytes per page for PDFs whose pages can't be counted (scans run 100–450 KB a page).
const BYTES_PER_PAGE = 250000;
const RANGE = { low: 0.8, high: 1.2 };
// With adaptive reading most deeds are read once; assume about 1 in 6 is re-read.
const SECOND_READING_SHARE = 0.15;
const LEARNING_RATE = 0.3;
const FACTOR_BOUNDS = [0.3, 4];

const usdOf = (model, inputTokens, outputTokens, at) => priceCall({ model, inputTokens, outputTokens, at }).usd ?? 0;

/**
 * Expected cost of one document, in USD, before any correction.
 * `readings` is how many times the deed is read (1–2; adaptive reading
 * averages in between).
 */
function documentUsd({ pages, models, readings, at }) {
  const input = pages * INPUT_TOKENS_PER_PAGE;
  const classify = usdOf(models.classify, input, CLASSIFY_OUTPUT_TOKENS, at);
  const extract = readings * usdOf(models.extract, input, EXTRACT_OUTPUT_TOKENS, at);
  return classify + extract;
}

const pagesOf = (file) => (file.pages > 0 ? file.pages : Math.max(1, Math.round((file.size || 0) / BYTES_PER_PAGE)));

function createCostEstimator({ filePath = null, now = () => new Date() } = {}) {
  let factor = 1;
  try {
    if (filePath && fs.existsSync(filePath)) factor = Number(JSON.parse(fs.readFileSync(filePath, 'utf8')).factor) || 1;
  } catch {
    factor = 1; // a corrupt file only costs the learned correction
  }

  /**
   * @param {{ pages?: number|null, size?: number }[]} files
   * @param {{ models: {classify:string, extract:string}, minReadings: number, maxReadings: number, usdToInr: number }} config
   */
  function estimate(files, { models, minReadings, maxReadings, usdToInr }) {
    const at = now().toISOString();
    const pages = files.map(pagesOf);
    const usdLow = pages.reduce((n, p) => n + documentUsd({ pages: p, models, readings: minReadings, at }), 0) * factor;
    const usdHigh = pages.reduce((n, p) => n + documentUsd({ pages: p, models, readings: maxReadings, at }), 0) * factor;
    const inr = (usd) => Math.round(usd * usdToInr * 100) / 100;
    return {
      totalPages: pages.reduce((a, b) => a + b, 0),
      pagesGuessed: files.filter((f) => !(f.pages > 0)).length,
      inrLow: inr(usdLow * RANGE.low),
      inrHigh: inr(usdHigh * RANGE.high),
      inrLikely: inr(usdLow + SECOND_READING_SHARE * (usdHigh - usdLow)),
      usdToInr,
      models,
    };
  }

  /** After a run: move the correction toward actual / predicted. */
  function record(actualInr, predictedInr) {
    if (!(actualInr > 0) || !(predictedInr > 0)) return;
    const ratio = actualInr / (predictedInr / factor); // vs. the uncorrected prediction
    factor = Math.min(FACTOR_BOUNDS[1], Math.max(FACTOR_BOUNDS[0], factor + LEARNING_RATE * (ratio - factor)));
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify({ factor }, null, 2));
    } catch (err) {
      console.warn('[estimate] could not save learned cost factor:', err.message);
    }
  }

  return { estimate, record, factor: () => factor };
}

module.exports = { createCostEstimator, documentUsd, pagesOf };
