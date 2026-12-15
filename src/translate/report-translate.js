// Tamil Legal Scrutiny Report. The English report's text (findings, red
// flags, conclusion, opinion) goes to Gemini as one list of strings and comes
// back as the same list in Tamil; the fixed headings and labels are written
// here, in both languages, so they never vary. Names, numbers and bracketed
// placeholders are kept as they are.

const crypto = require('crypto');
const { withRetry, reportUsage } = require('../gemini/client');
const { glossaryPrompt } = require('./glossary');
const { maskAadhaarInText } = require('../privacy/aadhaar');

const MODEL = require('../gemini/models').modelFor('translate');
const TIMEOUT_MS = Number(process.env.GEMINI_TRANSLATE_TIMEOUT_MS) || 180000;

// Bilingual labels used by generate-report.js when reportData.labels is set.
const TAMIL_LABELS = Object.freeze({
  title: 'சட்ட ஆய்வு அறிக்கை / LEGAL SCRUTINY REPORT',
  referenceNo: 'குறிப்பு எண் / Reference No.:',
  dateOfReport: 'அறிக்கை தேதி / Date of Report:',
  clientPurchaser: 'வாடிக்கையாளர் / வாங்குபவர் / Client / Purchaser:',
  vendors: 'விற்பவர்(கள்) / Vendor(s):',
  propertySchedule: 'சொத்து / அட்டவணை / Property / Schedule:',
  surveyNo: 'புல எண் (பழைய → புதிய) / Survey No. (Old → New):',
  preparedBy: 'தயாரித்தவர் (வழக்கறிஞர்) / Prepared By (Advocate):',
  enrollment: 'பதிவு எண் / Enrollment / Bar No.:',
  sections: {
    section1: 'ஆவண விவரம் / DOCUMENT DESCRIPTION',
    section2: 'கடந்த 35 ஆண்டுகளுக்கான உரிமை வரலாறு / TITLE FLOW FOR THE PAST 35 YEARS',
    section3: 'விற்பவர் மற்றும் வாங்குபவர் விவரங்கள் / VENDOR AND PURCHASER DETAILS',
    section4: 'பழைய மற்றும் புதிய புல எண் / OLD SURVEY NUMBER AND NEW SURVEY NUMBER',
    section5: 'நிலப்பரப்பு விவரங்கள் / EXTENT DETAILS',
  },
  findings: 'கண்டறிவுகள் / Findings',
  redFlags: 'கவனிக்க வேண்டியவை / POINTS REQUIRING ATTENTION',
  redFlagsLabel: 'அமைப்பு சோதனைகள் / System checks',
  conclusion: 'முடிவுரை / CONCLUSION',
  conclusionIntro: 'கிடைக்கப்பெற்ற உரிமை ஆவணங்களின் ஆய்வின் அடிப்படையில், ஒவ்வொரு கேள்விக்கும் அமைப்பு பரிந்துரைக்கும் நிலை கீழே (வெளியிடுவதற்கு முன் வழக்கறிஞர் உறுதிப்படுத்த வேண்டும்):',
  finalOpinion: 'இறுதி சட்டக் கருத்து / Final Legal Opinion:',
  overallOpinion: 'ஒட்டுமொத்த கருத்து / Overall Opinion',
  machineNote: 'இது இயந்திர மொழிபெயர்ப்பு. ஆங்கில அறிக்கையே மூல ஆவணம்; முரண்பாடு இருந்தால் ஆங்கில அறிக்கையே செல்லும். / Machine translation — the English report is the original and prevails.',
});

// The strings that get translated, by path. Reference number, date, vendor
// names and survey numbers are left alone.
function translatablePaths(reportData) {
  const paths = [['subtitle'], ['clientPurchaser'], ['propertySchedule'], ['redFlags'], ['overallOpinion']];
  Object.keys(reportData.sections || {}).forEach((k) => paths.push(['sections', k]));
  (reportData.conclusion || []).forEach((_, i) => paths.push(['conclusion', i, 'question'], ['conclusion', i, 'systemSuggested']));
  return paths.filter((p) => typeof getAt(reportData, p) === 'string' && getAt(reportData, p).trim());
}

const getAt = (obj, p) => p.reduce((o, k) => (o == null ? undefined : o[k]), obj);

// Immutable set: returns a copy with the value at path p replaced.
function setAt(obj, [k, ...rest], value) {
  const next = rest.length ? setAt(obj[k], rest, value) : value;
  if (Array.isArray(obj)) return obj.map((v, i) => (i === k ? next : v));
  return { ...obj, [k]: next };
}

function reportPrompt(texts, glossary) {
  return `You are translating a property title Legal Scrutiny Report written by a Tamil Nadu advocate's office from English into Tamil.

Below is a JSON array of ${texts.length} text blocks from the report. Return {"texts": [...]} with exactly ${texts.length} strings: the Tamil translation of each block, in the same order.

Rules:
- Formal legal Tamil as used in Tamil Nadu title opinions. Do not summarise, explain or add anything; keep every line break and numbered point.
- Copy every number exactly as written, in Western digits — years, periods ("30 years"), survey numbers, document numbers, dates, amounts, extents, PAN/Aadhaar numbers. Never change, correct, add or drop a number, even if it looks inconsistent with another block. Keep names of places as written. Write a person's name in Tamil script followed by the English spelling in brackets the first time it appears in a block.
- Keep anything inside square brackets, e.g. [VENDOR NAME(S)], exactly as it is.
- Keep "[Problem]" and "[Verify]" markers as [சிக்கல்] and [சரிபார்க்க].${glossaryPrompt(glossary, { from: 'English' })}

Blocks:
${JSON.stringify(texts)}`;
}

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: { texts: { type: 'ARRAY', items: { type: 'STRING' } } },
  required: ['texts'],
};

// Every number in a block (years, survey and document numbers, amounts,
// extents) must come back unchanged — a translation that "corrects" 30 years
// to 35 is worse than none.
const numbersOf = (text) => (String(text).match(/\d+(?:[.,/]\d+)*/g) || []).map((n) => n.replace(/,/g, '')).sort();
const sameNumbers = (a, b) => JSON.stringify(numbersOf(a)) === JSON.stringify(numbersOf(b));

/**
 * Translates, then checks each block's numbers against the English. Blocks
 * that differ are translated once more; any still wrong keep the English.
 * @returns {Promise<{ texts: string[], keptEnglish: number[] }>}
 */
async function translateChecked(texts, translateOnce) {
  const first = await translateOnce(texts);
  const bad = texts.map((t, i) => i).filter((i) => !sameNumbers(texts[i], first[i]));
  if (!bad.length) return { texts: first, keptEnglish: [] };
  const second = await translateOnce(bad.map((i) => texts[i]));
  const fixed = new Map(bad.map((i, k) => [i, sameNumbers(texts[i], second[k]) ? second[k] : null]));
  return {
    texts: first.map((t, i) => (fixed.has(i) ? fixed.get(i) ?? texts[i] : t)),
    keptEnglish: [...fixed].filter(([, v]) => v === null).map(([i]) => i),
  };
}

/** Calls Gemini; returns the translated strings, same length and order. */
async function translateTexts(ai, texts, { glossary = [], onUsage, model = MODEL } = {}) {
  const response = await withRetry(() => ai.models.generateContent({
    model,
    contents: reportPrompt(texts, glossary),
    config: {
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
      thinkingConfig: { thinkingLevel: 'low' },
    },
  }), { label: 'report translation', timeoutMs: TIMEOUT_MS });
  reportUsage(onUsage, 'translate', model, response);
  const out = JSON.parse(response.text || '{}').texts;
  if (!Array.isArray(out) || out.length !== texts.length || out.some((t) => typeof t !== 'string')) {
    throw new Error(`Report translation returned ${Array.isArray(out) ? out.length : 'no'} blocks for ${texts.length}.`);
  }
  return out;
}

/**
 * The report data with its text in Tamil and bilingual labels.
 * @param {object} reportData  masked English report data (buildReportData)
 * @param {(texts: string[]) => Promise<string[]>} translate
 */
async function tamilReportData(reportData, translate) {
  const paths = translatablePaths(reportData);
  const { texts, keptEnglish } = await translateChecked(paths.map((p) => getAt(reportData, p)), translate);
  const withText = paths.reduce((data, p, i) => setAt(data, p, maskAadhaarInText(texts[i])), reportData);
  return { ...withText, language: 'ta', labels: TAMIL_LABELS, keptEnglish: keptEnglish.map((i) => paths[i].join('.')) };
}

/** Stable id of the English report's content (the date is left out). */
function reportHash(reportData) {
  const { dateOfReport: _d, ...rest } = reportData;
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex').slice(0, 16);
}

module.exports = { tamilReportData, translateTexts, translatablePaths, reportHash, reportPrompt, sameNumbers, TAMIL_LABELS };
