const test = require('node:test');
const assert = require('node:assert');
const { priceCall, usdToInrRate, DEFAULT_USD_INR } = require('../src/usage/pricing');
const { usageEntry, summarizeUsage } = require('../src/usage/meter');
const { createRunState } = require('../src/pipeline/run-state');
const { createTimings } = require('../src/pipeline/timings');

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('pro is priced per 1M tokens, with thinking billed as output', () => {
  const { usd, priced } = priceCall({ model: 'gemini-3.1-pro-preview', inputTokens: 100000, outputTokens: 10000, thinkingTokens: 5000, at: '2026-12-15T00:00:00Z' });
  assert.strictEqual(priced, true);
  close(usd, (100000 * 2 + 15000 * 12) / 1e6);
});

test('pro prompts over 200k tokens use the higher tier for the whole call', () => {
  const { usd } = priceCall({ model: 'gemini-3.1-pro-preview', inputTokens: 250000, outputTokens: 1000, at: '2026-12-15T00:00:00Z' });
  close(usd, (250000 * 4 + 1000 * 18) / 1e6);
});

test('flash moves from introductory to standard price on 1 January 2027', () => {
  const call = { model: 'gemini-3.8-flash', inputTokens: 1e6, outputTokens: 1e6 };
  close(priceCall({ ...call, at: '2026-12-31T23:00:00Z' }).usd, 0.75 + 3.75);
  close(priceCall({ ...call, at: '2027-01-01T00:00:00Z' }).usd, 1.5 + 7.5);
});

test('an unknown model is reported as unpriced rather than guessed', () => {
  assert.deepStrictEqual(priceCall({ model: 'gemini-9-ultra', inputTokens: 10, at: '2026-12-15' }), { usd: null, priced: false });
});

test('the rupee rate comes from USD_INR_RATE, falling back to the default', () => {
  assert.strictEqual(usdToInrRate({ USD_INR_RATE: '88.5' }), 88.5);
  assert.strictEqual(usdToInrRate({ USD_INR_RATE: 'abc' }), DEFAULT_USD_INR);
  assert.strictEqual(usdToInrRate({}), DEFAULT_USD_INR);
});

test('usage entries read the resolved model and token counts off the response', () => {
  const response = { modelVersion: 'gemini-3.8-flash', usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 300, totalTokenCount: 1500 } };
  const e = usageEntry({ step: 'classify', requestedModel: 'gemini-flash-latest', response, at: '2026-12-15T00:00:00Z' });
  assert.strictEqual(e.model, 'gemini-3.8-flash');
  assert.deepStrictEqual([e.inputTokens, e.outputTokens, e.thinkingTokens, e.totalTokens], [1000, 200, 300, 1500]);
  close(e.usd, (1000 * 0.75 + 500 * 3.75) / 1e6);
  assert.ok(Object.isFrozen(e));
});

test('a response without usage metadata counts as zero tokens', () => {
  const e = usageEntry({ step: 'extract', requestedModel: 'gemini-pro-latest', response: {} });
  assert.strictEqual(e.totalTokens, 0);
  assert.strictEqual(e.model, 'gemini-pro-latest');
  assert.strictEqual(e.priced, false);
});

test('summaries add up by step, model and document, in dollars and rupees', () => {
  const at = '2026-12-15T00:00:00Z';
  const mk = (step, label, model, inputTokens, outputTokens) =>
    usageEntry({ step, requestedModel: model, response: { modelVersion: model, usageMetadata: { promptTokenCount: inputTokens, candidatesTokenCount: outputTokens } }, at })
  const entries = [
    { ...mk('classify', null, 'gemini-3.8-flash', 1e6, 0), label: 'deed' },
    { ...mk('extract', null, 'gemini-3.1-pro-preview', 1e5, 1e4), label: 'deed' },
    { ...mk('extract', null, 'gemini-3.1-pro-preview', 1e5, 1e4), label: 'poa' },
    { ...mk('extract', null, 'mystery-model', 5, 5), label: 'poa' },
  ];
  const s = summarizeUsage(entries, { usdToInr: 90 });
  assert.strictEqual(s.calls, 4);
  close(s.usd, 0.75 + 2 * (0.2 + 0.12));
  close(s.inr, s.usd * 90);
  assert.strictEqual(s.byStep.extract.calls, 3);
  assert.strictEqual(s.byModel['gemini-3.1-pro-preview'].calls, 2);
  close(s.byDocument.deed.usd, 0.75 + 0.32);
  assert.deepStrictEqual(s.unpricedModels, ['mystery-model']);
});

test('run state reports usage and resets it on a new run', () => {
  const run = createRunState({ timings: createTimings(null), usdToInr: 100 });
  run.start([{ label: 'a' }], 'x');
  run.addUsage(usageEntry({ step: 'classify', requestedModel: 'gemini-3.8-flash', response: { usageMetadata: { promptTokenCount: 1e6 } }, at: '2026-12-15T00:00:00Z' }));
  assert.strictEqual(run.get().usage.calls, 1);
  close(run.get().usage.inr, 75);
  run.start([{ label: 'b' }], 'x');
  assert.strictEqual(run.get().usage.calls, 0);
});

test('the price sheet warns about the flash price rise two weeks ahead', () => {
  const { priceSheet } = require('../src/usage/pricing');
  const soon = priceSheet({ now: new Date('2026-12-20T00:00:00Z') });
  assert.strictEqual(soon.upcomingChanges.length, 1);
  assert.strictEqual(soon.upcomingChanges[0].name, 'Gemini 3.8 Flash');
  assert.strictEqual(soon.upcomingChanges[0].to.input, 1.5);
  assert.strictEqual(priceSheet({ now: new Date('2026-11-01T00:00:00Z') }).upcomingChanges.length, 0);
  assert.strictEqual(priceSheet({ now: new Date('2027-03-01T00:00:00Z') }).stale, true);
  const pro = soon.models.find((m) => m.name === 'Gemini 3.1 Pro');
  assert.strictEqual(pro.periods[0].tiers[1].maxPromptTokens, null); // Infinity is not JSON
});

test('cached input tokens are billed at a tenth of the input rate', () => {
  const { priceCall } = require('../src/usage/pricing');
  const at = '2026-12-15T00:00:00Z';
  const full = priceCall({ model: 'gemini-3.1-pro-preview', inputTokens: 100_000, at }).usd;
  const cached = priceCall({ model: 'gemini-3.1-pro-preview', inputTokens: 100_000, cachedTokens: 100_000, at }).usd;
  assert.ok(Math.abs(full - 0.2) < 1e-9);
  assert.ok(Math.abs(cached - 0.02) < 1e-9);
  const { usageEntry } = require('../src/usage/meter');
  const e = usageEntry({ step: 'translate', requestedModel: 'gemini-3.8-flash', at, response: { usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 800, candidatesTokenCount: 0 } } });
  assert.strictEqual(e.cachedTokens, 800);
  assert.ok(Math.abs(e.usd - (200 * 0.75 + 800 * 0.075) / 1e6) < 1e-12);
});
