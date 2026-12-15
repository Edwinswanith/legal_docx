// What a Gemini call costs, from the token counts the API returns with every
// response. Prices are USD per 1M tokens, Paid Tier, from
// https://ai.google.dev/gemini-api/docs/pricing (checked 2026-12-15).
// Thinking tokens are billed at the output rate. Google changes these —
// re-check the page and update this table when a model or price moves.
//
// Matched against the *resolved* model the API reports (response.modelVersion,
// e.g. "gemini-3.1-pro-preview"), not the "-latest" alias the code asks for,
// so an alias moving to a new model shows up as "price unknown" instead of
// being silently billed at the old model's rate.

// When the table below was last compared with Google's pricing page.
const PRICES_CHECKED_ON = '2026-12-15';

const PRICE_TABLE = Object.freeze([
  {
    name: 'Gemini 3.1 Pro',
    model: /^gemini-3\.1-pro/,
    periods: [
      {
        // Long prompts are billed at a higher rate for the whole request.
        tiers: [
          { maxPromptTokens: 200000, input: 2.0, output: 12.0 },
          { maxPromptTokens: Infinity, input: 4.0, output: 18.0 },
        ],
      },
    ],
  },
  {
    name: 'Gemini 3.8 Flash',
    model: /^gemini-3\.8-flash/,
    periods: [
      { until: '2026-12-31', tiers: [{ maxPromptTokens: Infinity, input: 0.75, output: 3.75 }] }, // introductory
      { tiers: [{ maxPromptTokens: Infinity, input: 1.5, output: 7.5 }] },
    ],
  },
  {
    name: 'Gemini 3.5 Flash-Lite',
    model: /^gemini-3\.5-flash-lite/,
    periods: [{ tiers: [{ maxPromptTokens: Infinity, input: 0.3, output: 2.5 }] }],
  },
]);

const PER_MILLION = 1_000_000;

// Input tokens served from Gemini's cache (implicit caching: the same PDF sent
// again as the start of the prompt, e.g. each translation chunk) cost 10% of
// the input rate on the Standard tier — $0.20 vs $2 per 1M for 3.1 Pro.
const CACHED_INPUT_SHARE = 0.1;

// Used only when USD_INR_RATE is not set. A rough mid-2026 market rate; set
// USD_INR_RATE to the rate you are actually billed at.
const DEFAULT_USD_INR = 95;

function usdToInrRate(env = process.env) {
  const rate = Number(env.USD_INR_RATE);
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_USD_INR;
}

function periodFor(entry, isoDate) {
  const day = isoDate.slice(0, 10);
  return entry.periods.find((p) => !p.until || day <= p.until) || null;
}

/**
 * Price one call. Returns { usd: number|null, priced: boolean }.
 * @param {{ model: string, inputTokens: number, cachedTokens?: number, outputTokens: number, thinkingTokens: number, at: string }} call
 *   inputTokens includes cachedTokens, as the API reports them.
 */
function priceCall({ model, inputTokens = 0, cachedTokens = 0, outputTokens = 0, thinkingTokens = 0, at }) {
  const entry = PRICE_TABLE.find((e) => e.model.test(model || ''));
  const period = entry && periodFor(entry, at || new Date().toISOString());
  if (!period) return { usd: null, priced: false };
  const tier = period.tiers.find((t) => inputTokens <= t.maxPromptTokens);
  const cached = Math.min(cachedTokens, inputTokens);
  const inputCost = (inputTokens - cached) * tier.input + cached * tier.input * CACHED_INPUT_SHARE;
  const usd = (inputCost + (outputTokens + thinkingTokens) * tier.output) / PER_MILLION;
  return { usd, priced: true };
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * The price table in plain JSON for the admin page, with any price change
 * due within `warnDays` days (a period ending soon).
 */
function priceSheet({ now = new Date(), warnDays = 14 } = {}) {
  const today = now.toISOString().slice(0, 10);
  const models = PRICE_TABLE.map((e) => ({
    name: e.name,
    pattern: e.model.source,
    periods: e.periods.map((p) => ({
      until: p.until || null,
      current: periodFor(e, now.toISOString()) === p,
      tiers: p.tiers.map((t) => ({ ...t, maxPromptTokens: Number.isFinite(t.maxPromptTokens) ? t.maxPromptTokens : null })),
    })),
  }));
  const upcomingChanges = PRICE_TABLE.flatMap((e) => {
    const current = periodFor(e, now.toISOString());
    if (!current?.until) return [];
    const daysLeft = Math.ceil((Date.parse(`${current.until}T23:59:59Z`) - now.getTime()) / DAY_MS);
    const next = e.periods[e.periods.indexOf(current) + 1];
    return daysLeft <= warnDays && next
      ? [{ name: e.name, until: current.until, daysLeft, from: current.tiers[0], to: next.tiers[0] }]
      : [];
  });
  const daysSinceChecked = Math.floor((Date.parse(today) - Date.parse(PRICES_CHECKED_ON)) / DAY_MS);
  return { checkedOn: PRICES_CHECKED_ON, daysSinceChecked, stale: daysSinceChecked > 31, models, upcomingChanges };
}

module.exports = { priceCall, priceSheet, usdToInrRate, DEFAULT_USD_INR, PRICE_TABLE, PRICES_CHECKED_ON };
