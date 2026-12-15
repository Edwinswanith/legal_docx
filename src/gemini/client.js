const path = require('path');
const { logEvent, errorCode } = require('../obs/log');
const { noKeyError } = require('./key-problems');
const { GoogleGenAI, createUserContent, createPartFromUri } = require('@google/genai');
const { getClassificationSchema, getExtractionSchema, registryCatalogForPrompt } = require('../registry/build-schema');
const { usageEntry } = require('../usage/meter');

// Pinned model ids and why: see ./models.js.
const { modelFor } = require('./models');

const CLASSIFY_MODEL = modelFor('classify');
const EXTRACT_MODEL = modelFor('extract');

// A single-slot server has exactly one job running at a time — a network
// call that stalls with no timeout hangs that job (and blocks every future
// upload) forever instead of failing. Every SDK call below is bounded.
const REQUEST_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 90000;
const httpOptions = { timeout: REQUEST_TIMEOUT_MS };
// Full-schema extraction on a long scan with the pro model routinely runs past
// 90s; the accuracy harness saw 499 CANCELLED / 504 on exactly those calls.
const EXTRACT_TIMEOUT_MS = Number(process.env.GEMINI_EXTRACT_TIMEOUT_MS) || 240000;
const extractHttpOptions = { timeout: EXTRACT_TIMEOUT_MS };

// Which Gemini API key to use, asked afresh for every client so a key changed
// in Settings applies to the next call. The server registers the firm's key
// store (key-store.js); the command-line scripts use the environment.
let keyProvider = null;
/** @param {(() => string|null) | null} provider */
function setApiKeyProvider(provider) {
  keyProvider = provider;
}

function createClient() {
  if (keyProvider) {
    const apiKey = keyProvider();
    if (!apiKey) throw noKeyError();
    return new GoogleGenAI({ apiKey });
  }
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Missing GEMINI_API_KEY. Copy .env.example to .env and set GEMINI_API_KEY=<key from https://aistudio.google.com/apikey>.',
    );
  }
  return new GoogleGenAI({ apiKey });
}

const KEY_CHECK_TIMEOUT_MS = 20000;

/**
 * Asks Google whether this key works and can use the deed-reading model
 * (a free metadata call — no tokens are billed).
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
async function checkGeminiKey(apiKey) {
  try {
    const ai = new GoogleGenAI({ apiKey });
    await withTimeout(ai.models.get({ model: EXTRACT_MODEL, config: { httpOptions: { timeout: KEY_CHECK_TIMEOUT_MS } } }), KEY_CHECK_TIMEOUT_MS + 2000, 'key check');
    return { ok: true };
  } catch (err) {
    if (Number(err.status) === 400 || Number(err.status) === 401) return { ok: false, error: 'Google rejected this key. Copy it again from Google AI Studio (aistudio.google.com/apikey).' };
    if (Number(err.status) === 403) return { ok: false, error: 'This key is not allowed to use the Gemini API. Check that its Google project has the Gemini API enabled.' };
    if (Number(err.status) === 404) return { ok: false, error: `This key cannot use ${EXTRACT_MODEL}, the model that reads the deeds. Check the key's project and region in Google AI Studio.` };
    if (Number(err.status) === 429) return { ok: false, error: 'This key has no quota left right now. Check its limits and billing in Google AI Studio, then try again.' };
    return { ok: false, error: 'Could not reach Google to check the key. Try again in a minute.' };
  }
}

// Uploads via the Files API and waits for the async processing Gemini does
// on PDFs (OCR/layout) to reach ACTIVE before it can be referenced in a
// generateContent call.
async function uploadDocument(ai, filePath) {
  // NOTE: files.upload() uses a resumable-upload protocol internally, and
  // passing `httpOptions` into its config breaks that (confirmed: it turns
  // a normal upload into a 404). The outer withTimeout()/withRetry() below
  // still bound this call from the outside, without touching the SDK's own
  // request shape.
  const uploaded = await withRetry(() =>
    ai.files.upload({
      file: filePath,
      config: { mimeType: 'application/pdf', displayName: path.basename(filePath) },
    }),
    { label: 'upload' },
  );
  return waitUntilActive(ai, uploaded);
}

// The API occasionally returns a transient 503 ("deadline expired") under
// load, or a call can stall past REQUEST_TIMEOUT_MS with no response at
// all — retry a few times with backoff before surfacing either as a real
// failure, rather than letting a stalled call hang the single-slot server.
// Belt-and-suspenders: `httpOptions.timeout` should bound every call above,
// but if the SDK ever fails to honor it (a hung DNS lookup, a stalled
// socket before the request is even sent), this guarantees the promise
// still settles instead of leaving the single-slot server stuck forever.
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Logs one line per call (latency, attempts, outcome) — see src/obs/log.js.
async function withRetry(fn, { attempts = 3, baseDelayMs = 3000, label = 'request', timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  let lastErr;
  const started = Date.now();
  for (let i = 0; i < attempts; i += 1) {
    try {
      const result = await withTimeout(fn(), timeoutMs + 15000, label);
      logEvent('gemini_request', { label, ok: true, attempts: i + 1, ms: Date.now() - started });
      return result;
    } catch (err) {
      lastErr = err;
      const transient = /503|504|499|UNAVAILABLE|CANCELLED|DEADLINE_EXCEEDED|deadline|timeout|ETIMEDOUT|ECONNRESET/i.test(err.message || err.name || '');
      if (!transient || i === attempts - 1) {
        logEvent('gemini_request', { label, ok: false, attempts: i + 1, ms: Date.now() - started, error: errorCode(err) });
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** i));
    }
  }
  throw lastErr;
}

async function waitUntilActive(ai, file, { pollMs = 2000, timeoutMs = 180000 } = {}) {
  const started = Date.now();
  let current = file;
  while (current.state === 'PROCESSING') {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for ${current.name} to become ACTIVE.`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    current = await withRetry(() => ai.files.get({ name: current.name, config: { httpOptions } }), { label: 'file status' });
  }
  if (current.state !== 'ACTIVE') {
    throw new Error(`File ${current.name} failed to process: ${JSON.stringify(current.error || current.state)}`);
  }
  return current;
}

const CLASSIFY_PROMPT = `You are looking at a scanned Indian property/title document. It may be printed, handwritten, or a mix; it may be in English, Tamil, or both on the same page; it will usually carry non-judicial stamp paper watermarks and registrar ink stamps.

Classify it against exactly this registry of known document types:
${registryCatalogForPrompt()}

If the document is a multi-page PDF, base the classification on the primary deed it contains (a registration receipt bundled ahead of or behind the deed does not change the classification of the deed itself — but if the PDF's dominant content is itself just a receipt/acknowledgement with no deed text, classify it as REGISTRATION_RECEIPT).

If nothing in the registry genuinely fits, return UNCLASSIFIED and suggest a label — do not force a poor match.`;

// Every generateContent call reports its token usage through the caller's
// optional onUsage(entry) — see src/usage/meter.js.
function reportUsage(onUsage, step, requestedModel, response) {
  const entry = usageEntry({ step, requestedModel, response });
  logEvent('gemini_usage', {
    step, model: entry.model, inputTokens: entry.inputTokens, cachedTokens: entry.cachedTokens, outputTokens: entry.outputTokens,
    thinkingTokens: entry.thinkingTokens, usd: entry.usd, priced: entry.priced,
  });
  if (onUsage) onUsage(entry);
}

async function classifyDocument(ai, file, { onUsage } = {}) {
  const response = await withRetry(() =>
    ai.models.generateContent({
      model: CLASSIFY_MODEL,
      contents: createUserContent([createPartFromUri(file.uri, file.mimeType), CLASSIFY_PROMPT]),
      config: {
        responseMimeType: 'application/json',
        responseSchema: getClassificationSchema(),
        httpOptions,
      },
    }),
    { label: 'classify' },
  );
  reportUsage(onUsage, 'classify', CLASSIFY_MODEL, response);
  return JSON.parse(response.text);
}

function extractPrompt(docTypeLabel) {
  return `You are looking at a scanned Indian property/title document already classified as a "${docTypeLabel}". It may be printed, handwritten, or mixed Tamil/English, with stamp-paper watermarks and registrar ink stamps that are not part of the deed text.

Extract every field in the schema exactly as written in the document. Rules:
- Never invent a value. If a field is not present or not legible, omit it (or use null/empty array) rather than guessing.
- Transcribe numbers, dates, and names exactly as printed, including any inconsistent spelling — do not normalize or correct them.
- For every value you extract for a field listed under "citations", record which page it came from (pages are 1-indexed in the order supplied) and a short supporting quote.
- If a party's identity or a figure is genuinely ambiguous or hard to read, still extract your best reading and say so in "notes" rather than silently skipping it.

Conventions in these deeds that are easy to get wrong:
- Extent written "Acre 0.47 Cents" (or "Acre 0.47") means 0.47 ACRE (= 47 cents). Record extentValue "0.47" with extentUnit "Acre" — never "0.47" with unit "Cents".
- Survey numbers: the older "Survey No." / "S.No." / "Old Survey No." goes in oldSurveyNumber; the town-survey "T.S.No." goes in newSurveyNumber. Where the deed says "Old Survey No.X New Survey No.Y", X is old and Y is new. Do not put TSLR or block/ward references into the new survey number.
- Include every power agent / attorney who executes or represents a party as its own entry in parties (role "POWER AGENT"), with their PAN and Aadhaar if they appear anywhere in the document, including the ID-card pages at the end.
- Read PAN and Aadhaar numbers from the attached ID-card copies as well as the deed text; they often appear only there.`;
}

async function extractFields(ai, file, typeId, { model = EXTRACT_MODEL, onUsage } = {}) {
  const { getDocType } = require('../registry/doc-types');
  const docType = getDocType(typeId);
  const response = await withRetry(() =>
    ai.models.generateContent({
      model,
      contents: createUserContent([createPartFromUri(file.uri, file.mimeType), extractPrompt(docType.label)]),
      config: {
        responseMimeType: 'application/json',
        responseSchema: getExtractionSchema(typeId),
        httpOptions: extractHttpOptions,
      },
    }),
    { label: 'extract', timeoutMs: EXTRACT_TIMEOUT_MS },
  );
  reportUsage(onUsage, 'extract', model, response);
  return JSON.parse(response.text);
}

module.exports = { createClient, setApiKeyProvider, checkGeminiKey, uploadDocument, classifyDocument, extractFields, withRetry, reportUsage };
