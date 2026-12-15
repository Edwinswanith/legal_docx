// Encumbrance Certificate cross-check. The EC is the Sub-Registrar's list of
// every registered transaction on the survey numbers; the deeds supplied
// should match it both ways, and every mortgage in it should have a later
// release. Deterministic — no Gemini calls. Each finding is a red flag with
// a severity, a plain title and the documents behind it.

const { isChainType } = require('../registry/doc-types');
const { isTransferNature } = require('./title-chain');
const { extractYear, sortKey } = require('./dates');

const MIN_EC_YEARS = 30;
const MORTGAGE_NATURE = /mortgage|deposit of title|hypothecation|charge|அடமான/i;
const RELEASE_NATURE = /release|discharge|reconvey|redemption|receipt|விடுதலை|ரசீது/i;

const docKey = (number, year) => {
  const n = String(number ?? '').replace(/[^0-9]/g, '').replace(/^0+/, '');
  const y = extractYear(year);
  return n && y ? `${n}/${y}` : null;
};
const flag = (severity, code, title, detail, docIds = []) => ({ severity, code, title, detail, docIds });
const surveyKey = (s) => String(s ?? '').toUpperCase().replace(/\s+/g, '').replace(/^(S\.?NO\.?|SURVEY NO\.?)/, '');

function ecEntries(documents) {
  return documents.filter((d) => d.registryType === 'ENCUMBRANCE_CERTIFICATE')
    .flatMap((d) => (d.raw?.entries || []).map((row) => ({ ...row, key: docKey(row.documentNumber, row.documentYear), ecDocId: d.id, ecLabel: d.label })));
}

function periodYears(ec) {
  const from = extractYear(ec.raw?.periodFrom);
  const to = extractYear(ec.raw?.periodTo) || extractYear(ec.raw?.issueDate);
  return from && to ? { from, to, years: to - from + 1 } : null;
}

function checkCoverage(ecs) {
  if (!ecs.length) {
    return [flag('warn', 'NO_EC', 'No Encumbrance Certificate supplied',
      `Obtain an EC (Form 15, or Form 16 if nil) for at least ${MIN_EC_YEARS} years covering every survey number in the schedule, and upload it with the deeds.`)];
  }
  return ecs.flatMap((ec) => {
    const p = periodYears(ec);
    if (!p) return [flag('warn', 'EC_PERIOD_UNKNOWN', `EC period not read: ${ec.label}`, 'The search period could not be read from the certificate — check that it covers at least 30 years.', [ec.id])];
    return p.years < MIN_EC_YEARS
      ? [flag('warn', 'EC_PERIOD_SHORT', `EC covers only ${p.years} years (${p.from}–${p.to})`, `An EC for at least ${MIN_EC_YEARS} years is normally required; obtain one from ${p.to - MIN_EC_YEARS + 1}.`, [ec.id])]
      : [];
  });
}

// Transactions in the EC that transfer title but whose deed was not supplied.
function checkMissingDeeds(entries, uploadedKeys) {
  return entries.filter((e) => e.key && isTransferNature(e.natureOfDocument) && !MORTGAGE_NATURE.test(e.natureOfDocument || '') && !uploadedKeys.has(e.key)).map((e) =>
    flag('warn', 'EC_ENTRY_NO_DEED', `Deed not supplied: ${e.natureOfDocument || 'transaction'} ${e.key}`,
      `The EC (${e.ecLabel}, entry ${e.serialNumber || '?'}) lists ${e.executants || '?'} → ${e.claimants || '?'}${e.registrationDate ? ` on ${e.registrationDate}` : ''}. Obtain a copy of this deed to verify the chain.`, [e.ecDocId]));
}

// Deeds supplied, inside the EC's period, that the EC does not list.
function checkDeedsNotInEc(documents, ecs, entryKeys) {
  const periods = ecs.map(periodYears).filter(Boolean);
  if (!periods.length) return [];
  const from = Math.min(...periods.map((p) => p.from));
  const to = Math.max(...periods.map((p) => p.to));
  return documents.filter((d) => isChainType(d.registryType)).flatMap((d) => {
    const k = docKey(d.documentNumber, d.documentYear);
    const year = extractYear(d.documentYear);
    if (!k || !year || year < from || year > to || entryKeys.has(k)) return [];
    return [flag('danger', 'DEED_NOT_IN_EC', `Deed missing from the EC: ${d.label} (${k})`,
      `This deed falls inside the EC period ${from}–${to} but the EC does not list it — check the survey numbers searched, or whether the deed was registered.`, [d.id])];
  });
}

// Mortgages in the EC with no release, discharge or receipt registered after them.
function checkMortgages(entries) {
  const when = (e) => sortKey(e.registrationDate || e.executionDate, e.documentYear) ?? 0;
  const releases = entries.filter((e) => RELEASE_NATURE.test(e.natureOfDocument || ''));
  return entries.filter((e) => MORTGAGE_NATURE.test(e.natureOfDocument || '') && !RELEASE_NATURE.test(e.natureOfDocument || ''))
    .filter((m) => !releases.some((r) => when(r) >= when(m)))
    .map((m) => flag('danger', 'UNRELEASED_MORTGAGE', `Mortgage with no release: ${m.key || m.natureOfDocument}`,
      `The EC lists a ${m.natureOfDocument} by ${m.executants || '?'} in favour of ${m.claimants || '?'}${m.registrationDate ? ` on ${m.registrationDate}` : ''}, and no release or discharge after it. Obtain the release deed or a no-dues letter.`, [m.ecDocId]));
}

// Survey numbers in the deeds that the EC search did not cover.
function checkSurveysSearched(documents, ecs) {
  const searched = new Set(ecs.flatMap((ec) => (ec.raw?.surveyNumbersSearched || []).map(surveyKey)).filter(Boolean));
  if (!searched.size) return [];
  const inDeeds = new Set(documents.filter((d) => isChainType(d.registryType))
    .flatMap((d) => d.propertySchedules.flatMap((s) => [s.oldSurveyNumber, s.newSurveyNumber]))
    .map(surveyKey).filter(Boolean));
  const missing = [...inDeeds].filter((s) => !searched.has(s));
  return missing.length
    ? [flag('warn', 'EC_SURVEY_NOT_SEARCHED', `EC does not cover survey no. ${missing.join(', ')}`, 'These survey numbers appear in the deeds but not in the EC search — obtain an EC for them too.', ecs.map((e) => e.id))]
    : [];
}

/** @returns {object[]} red flags from the Encumbrance Certificate(s) in this matter */
function checkEncumbranceCertificates(documents) {
  const ecs = documents.filter((d) => d.registryType === 'ENCUMBRANCE_CERTIFICATE');
  const entries = ecEntries(documents);
  const uploadedKeys = new Set(documents.filter((d) => isChainType(d.registryType)).map((d) => docKey(d.documentNumber, d.documentYear)).filter(Boolean));
  const entryKeys = new Set(entries.map((e) => e.key).filter(Boolean));
  return [
    ...checkCoverage(ecs),
    ...(ecs.length ? checkMissingDeeds(entries, uploadedKeys) : []),
    ...checkDeedsNotInEc(documents, ecs, entryKeys),
    ...checkMortgages(entries),
    ...checkSurveysSearched(documents, ecs),
  ];
}

module.exports = { checkEncumbranceCertificates, docKey, flag, MIN_EC_YEARS };
