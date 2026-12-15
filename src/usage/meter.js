// Turns Gemini responses into usage entries (tokens + cost of one call) and
// adds a list of entries up into the totals the UI and CLI show.

const { priceCall } = require('./pricing');

/**
 * One API call's usage, from the response's usageMetadata.
 * @param {{ step: string, label?: string|null, requestedModel: string, response: any, at?: string }} input
 */
function usageEntry({ step, label = null, requestedModel, response, at = new Date().toISOString() }) {
  const meta = response?.usageMetadata || {};
  const inputTokens = meta.promptTokenCount || 0;
  const outputTokens = meta.candidatesTokenCount || 0;
  const thinkingTokens = meta.thoughtsTokenCount || 0;
  const cachedTokens = meta.cachedContentTokenCount || 0;
  const model = response?.modelVersion || requestedModel;
  const { usd, priced } = priceCall({ model, inputTokens, cachedTokens, outputTokens, thinkingTokens, at });
  return Object.freeze({
    step,
    label,
    model,
    at,
    inputTokens,
    cachedTokens,
    outputTokens,
    thinkingTokens,
    totalTokens: meta.totalTokenCount || inputTokens + outputTokens + thinkingTokens,
    usd,
    priced,
  });
}

const emptyTotals = () => ({ calls: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0, usd: 0 });

function addTo(totals, e) {
  return {
    calls: totals.calls + 1,
    inputTokens: totals.inputTokens + e.inputTokens,
    outputTokens: totals.outputTokens + e.outputTokens,
    thinkingTokens: totals.thinkingTokens + e.thinkingTokens,
    totalTokens: totals.totalTokens + e.totalTokens,
    usd: totals.usd + (e.usd || 0),
  };
}

function groupBy(entries, key) {
  return entries.reduce((acc, e) => {
    const k = e[key] || 'other';
    return { ...acc, [k]: addTo(acc[k] || emptyTotals(), e) };
  }, {});
}

const withInr = (totals, rate) => ({ ...totals, inr: totals.usd * rate });

const mapValues = (obj, fn) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, fn(v)]));

/**
 * Totals overall, per step (classify/extract/translate), per model and per
 * document, in USD and INR. Calls on a model with no known price add tokens
 * but no cost, and are listed in unpricedModels so the total isn't trusted blindly.
 */
function summarizeUsage(entries, { usdToInr }) {
  const total = entries.reduce(addTo, emptyTotals());
  return {
    ...withInr(total, usdToInr),
    usdToInr,
    unpricedModels: [...new Set(entries.filter((e) => !e.priced).map((e) => e.model))],
    byStep: mapValues(groupBy(entries, 'step'), (t) => withInr(t, usdToInr)),
    byModel: mapValues(groupBy(entries, 'model'), (t) => withInr(t, usdToInr)),
    byDocument: mapValues(groupBy(entries, 'label'), (t) => withInr(t, usdToInr)),
  };
}

module.exports = { usageEntry, summarizeUsage };
