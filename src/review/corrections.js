// Reviewer corrections to extracted fields. A correction names one existing
// field by path ("parties[1].panNumber", "propertySchedules[0].extentValue")
// and gives its new value. Originals are never changed: corrections are kept
// as an audit list on the run and applied on top when the report is rebuilt.

const PATH_RE = /^[A-Za-z][A-Za-z0-9]*(\[\d{1,3}\])?(\.[A-Za-z][A-Za-z0-9]*(\[\d{1,3}\])?){0,4}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
// Model commentary and source evidence are not facts to correct.
const NOT_EDITABLE = new Set(['citations', 'quote', 'page', 'reasoning']);
const MAX_VALUE_LENGTH = 2000;

/** "parties[1].panNumber" -> ['parties', 1, 'panNumber']; null if malformed. */
function parsePath(path) {
  if (typeof path !== 'string' || !PATH_RE.test(path)) return null;
  const tokens = [];
  for (const part of path.split('.')) {
    const m = part.match(/^([A-Za-z][A-Za-z0-9]*)(?:\[(\d+)\])?$/);
    if (FORBIDDEN_KEYS.has(m[1]) || NOT_EDITABLE.has(m[1])) return null;
    tokens.push(m[1]);
    if (m[2] !== undefined) tokens.push(Number(m[2]));
  }
  return tokens;
}

const isLeaf = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

function getAt(obj, tokens) {
  return tokens.reduce((cur, t) => (cur !== null && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, t) ? cur[t] : undefined), obj);
}

// Returns a copy of `obj` with the value at `tokens` replaced; `obj` is untouched.
function setAt(obj, tokens, value) {
  if (!tokens.length) return value;
  const [head, ...rest] = tokens;
  const copy = Array.isArray(obj) ? [...obj] : { ...obj };
  copy[head] = setAt(obj[head], rest, value);
  return copy;
}

/**
 * Check a proposed correction against the extraction it applies to.
 * @returns {{ ok: true, tokens: (string|number)[], original: any } | { ok: false, error: string }}
 */
function checkCorrection(extraction, path, value) {
  const tokens = parsePath(path);
  if (!tokens) return { ok: false, error: 'That field cannot be corrected.' };
  const original = getAt(extraction, tokens);
  if (original === undefined || !isLeaf(original)) return { ok: false, error: 'That field does not exist in this document.' };
  if (value !== null && typeof value !== 'string') return { ok: false, error: 'Send the corrected value as text.' };
  if (typeof value === 'string' && value.length > MAX_VALUE_LENGTH) return { ok: false, error: `Keep the value under ${MAX_VALUE_LENGTH} characters.` };
  return { ok: true, tokens, original };
}

/** The latest correction per field wins; corrections whose path no longer resolves are skipped. */
function applyCorrections(extraction, corrections) {
  const latest = new Map(corrections.map((c) => [c.path, c]));
  return [...latest.values()].reduce((acc, c) => {
    const check = checkCorrection(acc, c.path, c.value);
    return check.ok ? setAt(acc, check.tokens, c.value === '' ? null : c.value) : acc;
  }, extraction);
}

/** Every editable leaf field as { path, value }, in document order. */
function editableFields(extraction, prefix = '') {
  if (!extraction || typeof extraction !== 'object') return [];
  return Object.entries(extraction).flatMap(([key, value]) => {
    if (NOT_EDITABLE.has(key)) return [];
    const path = Array.isArray(extraction) ? `${prefix}[${key}]` : (prefix ? `${prefix}.${key}` : key);
    if (isLeaf(value)) return [{ path, value }];
    return editableFields(value, path);
  });
}

module.exports = { parsePath, checkCorrection, applyCorrections, editableFields, getAt };
