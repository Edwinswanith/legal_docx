// Translates a processed document page by page, Tamil -> English or
// English -> Tamil, straight from the scanned PDF (Gemini reads the scan;
// there is no separate OCR text to translate).
//
// Pages go in small chunks so no single response runs into the output-token
// limit or the request timeout on a 50-page deed. A chunk that comes back
// cut short or missing pages is reported, never padded out.

const { createUserContent, createPartFromUri } = require('@google/genai');
const { withRetry, reportUsage } = require('../gemini/client');
const { glossaryPrompt } = require('./glossary');

const TRANSLATE_MODEL = require('../gemini/models').modelFor('translate');
const PAGES_PER_CHUNK = Math.max(1, Number(process.env.TRANSLATE_PAGES_PER_CHUNK) || 5);
const TRANSLATE_TIMEOUT_MS = Number(process.env.GEMINI_TRANSLATE_TIMEOUT_MS) || 180000;
// Upper bound when the PDF's page count could not be read (see below).
const MAX_UNKNOWN_PAGES = 300;

const DIRECTIONS = Object.freeze({
  'ta-en': { from: 'Tamil', to: 'English', label: 'Tamil → English' },
  'en-ta': { from: 'English', to: 'Tamil', label: 'English → Tamil' },
});

const isDirection = (value) => Object.prototype.hasOwnProperty.call(DIRECTIONS, value);

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    pages: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { page: { type: 'INTEGER' }, text: { type: 'STRING' } },
        required: ['page', 'text'],
      },
    },
  },
  required: ['pages'],
};

function translatePrompt({ from, to }, firstPage, lastPage, glossary = []) {
  const range = firstPage === lastPage ? `page ${firstPage}` : `pages ${firstPage} to ${lastPage}`;
  return `You are translating a scanned Indian property/title document (deed, power of attorney, receipt, etc.) for a lawyer.

Translate ${range} of the attached PDF (pages are numbered 1, 2, 3… in the order supplied) from ${from} into ${to}. Return one entry per page, in order, for exactly those pages.

Rules:
- Translate every piece of text on each page, including stamp-paper text, registrar endorsements, seals and handwritten notes. Text in any other language (Tamil, English, Hindi on stamp paper) is translated into ${to} too; only text already in ${to} is kept as it is.
- Do not summarise, shorten, explain or add anything. Keep the document's own structure: headings, numbered clauses, schedules and tables (tables as plain lines, one row per line).
- Keep names of people and places, survey numbers, door numbers, document numbers, PAN/Aadhaar numbers, amounts, extents and dates exactly as written; numbers stay in Western digits. ${to === 'English' ? 'Transliterate Tamil names into English letters.' : 'Write names in Tamil script, followed by the English spelling in brackets the first time each appears.'}
- Use the standard legal term in ${to} for legal terms (e.g. vendor, purchaser, schedule property, encumbrance).
- Where text cannot be read, write [illegible]. Describe seals, signatures and photos in square brackets, e.g. [Seal of the Sub-Registrar], [Signature], [Photograph].
- If a page has no text, return it with the text [Blank page].
- If the document has fewer pages than asked for, return only the pages that exist — never make up a page.${glossaryPrompt(glossary, { from })}`;
}

function chunkRanges(pageCount, size = PAGES_PER_CHUNK) {
  const ranges = [];
  for (let first = 1; first <= pageCount; first += size) {
    ranges.push([first, Math.min(pageCount, first + size - 1)]);
  }
  return ranges;
}

async function translateRange(ai, file, direction, [firstPage, lastPage], onUsage, glossary) {
  const response = await withRetry(
    () =>
      ai.models.generateContent({
        model: TRANSLATE_MODEL,
        contents: createUserContent([createPartFromUri(file.uri, file.mimeType), translatePrompt(DIRECTIONS[direction], firstPage, lastPage, glossary)]),
        config: {
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA,
          // Thinking is billed as output and adds little to a straight translation.
          thinkingConfig: { thinkingLevel: 'low' },
          httpOptions: { timeout: TRANSLATE_TIMEOUT_MS },
        },
      }),
    { label: 'translate', timeoutMs: TRANSLATE_TIMEOUT_MS },
  );
  reportUsage(onUsage, 'translate', TRANSLATE_MODEL, response);

  // A response cut short (MAX_TOKENS) usually fails to parse or lacks its
  // last pages; either way those pages end up in `missing` below.
  let pages = [];
  try {
    pages = JSON.parse(response.text).pages || [];
  } catch {
    // A response cut off mid-JSON cannot be parsed; every page in it is missing.
  }
  const wanted = new Set(Array.from({ length: lastPage - firstPage + 1 }, (_, i) => firstPage + i));
  const kept = pages.filter((p) => wanted.has(p.page) && typeof p.text === 'string');
  const missing = [...wanted].filter((n) => !kept.some((p) => p.page === n));
  return { pages: kept, missing, model: response.modelVersion || TRANSLATE_MODEL };
}

// Page count unknown (some PDFs can't be counted locally): keep asking for the
// next chunk until one comes back short — the document has ended — or empty.
// Pages missing inside a full chunk can't be told apart from the end, so
// none are reported missing here.
async function translateUnknownLength(ai, file, { direction, onUsage, onChunk, glossary }) {
  let pages = [];
  let model = TRANSLATE_MODEL;
  for (let first = 1, done = 0; first <= MAX_UNKNOWN_PAGES; first += PAGES_PER_CHUNK) {
    const result = await translateRange(ai, file, direction, [first, first + PAGES_PER_CHUNK - 1], onUsage, glossary);
    pages = [...pages, ...result.pages];
    model = result.model;
    done += 1;
    onChunk({ done, total: null });
    if (result.pages.length < PAGES_PER_CHUNK) break;
  }
  return { direction, model, pages: [...pages].sort((a, b) => a.page - b.page), missingPages: [] };
}

/**
 * Translate a whole uploaded document.
 * @param {object} ai Gemini client
 * @param {{ uri: string, mimeType: string }} file an ACTIVE Gemini file
 * @param {{ direction: 'ta-en'|'en-ta', pageCount: number|null, onUsage?: Function, onChunk?: Function }} options
 * @returns {Promise<{ direction: string, model: string, pages: {page:number,text:string}[], missingPages: number[] }>}
 */
async function translateDocument(ai, file, { direction, pageCount, onUsage, onChunk = () => {}, glossary = [] }) {
  if (!isDirection(direction)) throw new Error(`Unknown translation direction: ${direction}`);
  if (!pageCount) return translateUnknownLength(ai, file, { direction, onUsage, onChunk, glossary });
  const ranges = chunkRanges(pageCount);
  let pages = [];
  let missingPages = [];
  let model = TRANSLATE_MODEL;
  for (const [i, range] of ranges.entries()) {
    const result = await translateRange(ai, file, direction, range, onUsage, glossary);
    pages = [...pages, ...result.pages];
    model = result.model;
    missingPages = [...missingPages, ...result.missing];
    onChunk({ done: i + 1, total: ranges.length });
  }
  return { direction, model, pages: [...pages].sort((a, b) => a.page - b.page), missingPages };
}

module.exports = { translateDocument, translatePrompt, chunkRanges, isDirection, DIRECTIONS, TRANSLATE_MODEL };
