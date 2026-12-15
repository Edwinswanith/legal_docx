// One JSON line per event on stdout, for the host's log search (Render keeps
// stdout). Only numbers, booleans and short strings are written — never
// document text, names or prompts. Off under the test runner and when
// LOG_GEMINI_CALLS=0.

const MAX_STRING = 80;

const clean = (fields) => Object.fromEntries(Object.entries(fields)
  .filter(([, v]) => v === null || ['number', 'boolean', 'string'].includes(typeof v))
  .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, MAX_STRING) : v]));

const enabled = () => !process.env.NODE_TEST_CONTEXT && process.env.LOG_GEMINI_CALLS !== '0';

/** @param {string} event @param {Record<string, unknown>} fields */
function logEvent(event, fields = {}, { write = (line) => process.stdout.write(line), force = false } = {}) {
  if (!force && !enabled()) return;
  write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...clean(fields) })}\n`);
}

// A short, content-free reason for a failed call: HTTP status or gRPC code.
function errorCode(err) {
  const text = `${err?.status ?? ''} ${err?.message ?? ''}`;
  const match = text.match(/\b(4\d\d|5\d\d)\b|UNAVAILABLE|CANCELLED|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|PERMISSION_DENIED|INVALID_ARGUMENT|timed out|ECONNRESET|ETIMEDOUT/i);
  return match ? match[0] : (err?.name || 'Error');
}

module.exports = { logEvent, errorCode };
