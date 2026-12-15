const test = require('node:test');
const assert = require('node:assert');
const { checkEncumbranceCertificates, docKey } = require('../src/pipeline/ec-check');
const { findRedFlags, sameName } = require('../src/pipeline/red-flags');

const doc = (over) => ({
  id: over.id, label: over.label || over.id, registryType: 'SALE_DEED', parties: [], propertySchedules: [],
  documentNumber: null, documentYear: null, executionDate: null, raw: {}, ...over,
});
const matter = (documents, over = {}) => ({
  documents,
  titleChain: { chain: [], meetsThirtyFiveYearRule: true, earliestYear: 1985, ...over.titleChain },
  surveyExtent: { parcels: [], ...over.surveyExtent },
});
const codes = (flags) => flags.map((f) => f.code).sort();
const NOW = { now: new Date('2026-12-15') };

const ec = (raw) => doc({ id: 'ec', label: 'EC', registryType: 'ENCUMBRANCE_CERTIFICATE', raw });

test('docKey normalises number and year', () => {
  assert.strictEqual(docKey('0129', '27.1.2011'), '129/2011');
  assert.strictEqual(docKey(null, 2011), null);
});

test('no EC supplied raises NO_EC', () => {
  assert.deepStrictEqual(codes(checkEncumbranceCertificates([doc({ id: 'a' })])), ['NO_EC']);
});

test('EC cross-check: short period, missing deed, deed not in EC, unreleased mortgage, survey not searched', () => {
  const docs = [
    ec({
      periodFrom: '01.01.2000', periodTo: '31.12.2024', surveyNumbersSearched: ['12/1'],
      entries: [
        { serialNumber: 1, documentNumber: '500', documentYear: 2005, natureOfDocument: 'Sale', executants: 'A', claimants: 'B' },
        { serialNumber: 2, documentNumber: '700', documentYear: 2010, natureOfDocument: 'Mortgage', registrationDate: '01.02.2010' },
      ],
    }),
    doc({ id: 's1', documentNumber: '900', documentYear: 2015, propertySchedules: [{ oldSurveyNumber: '12/1' }, { newSurveyNumber: '44/2' }] }),
  ];
  assert.deepStrictEqual(codes(checkEncumbranceCertificates(docs)),
    ['DEED_NOT_IN_EC', 'EC_ENTRY_NO_DEED', 'EC_PERIOD_SHORT', 'EC_SURVEY_NOT_SEARCHED', 'UNRELEASED_MORTGAGE']);
});

test('a later release clears the mortgage; a full EC with matching deeds raises nothing', () => {
  const docs = [
    ec({
      periodFrom: 1990, periodTo: 2024,
      entries: [
        { documentNumber: '500', documentYear: 2005, natureOfDocument: 'Sale Deed' },
        { documentNumber: '700', documentYear: 2010, natureOfDocument: 'Mortgage', registrationDate: '01.02.2010' },
        { documentNumber: '800', documentYear: 2012, natureOfDocument: 'Release of mortgage', registrationDate: '05.06.2012' },
      ],
    }),
    doc({ id: 's1', documentNumber: '500', documentYear: 2005 }),
  ];
  assert.deepStrictEqual(checkEncumbranceCertificates(docs), []);
});

test('sameName matches initials and order loosely, not different people', () => {
  assert.ok(sameName('V. SUMATHI', 'Sumathi V'));
  assert.ok(!sameName('R. Rengasamy', 'K. Karthiga'));
});

test('power of attorney: missing, dated after deed, used after principal died', () => {
  const deed = doc({ id: 'd', executionDate: '10.03.2020', documentYear: 2020,
    parties: [{ role: 'VENDOR', fullName: 'Ravi', representedByPoa: { agentName: 'Sudhakar', poaDocumentNumber: '33', poaDate: '2019' } }] });
  assert.ok(codes(findRedFlags(matter([deed]), NOW)).includes('POA_NOT_SUPPLIED'));

  const poa = doc({ id: 'p', registryType: 'GENERAL_POWER_OF_ATTORNEY', documentNumber: '33', documentYear: 2019, executionDate: '01.05.2021',
    parties: [{ role: 'PRINCIPAL', fullName: 'Ravi Kumar' }] });
  const death = doc({ id: 'dc', registryType: 'DEATH_CERTIFICATE', raw: { deceasedName: 'Ravi Kumar', dateOfDeath: '01.01.2020' } });
  const got = codes(findRedFlags(matter([deed, poa, death]), NOW));
  assert.ok(got.includes('POA_AFTER_DEED'));
  assert.ok(got.includes('POA_AFTER_DEATH'));
  assert.ok(!got.includes('POA_NOT_SUPPLIED'));
});

test('minor vendor is serious; adult parties are not flagged', () => {
  const d = doc({ id: 'd', parties: [{ role: 'VENDOR', fullName: 'Kavin', age: 15 }, { role: 'PURCHASER', fullName: 'Mala', age: 40 }] });
  const flags = findRedFlags(matter([d]), NOW).filter((f) => f.code === 'MINOR_PARTY');
  assert.strictEqual(flags.length, 1);
  assert.strictEqual(flags[0].severity, 'danger');
});

test('extent growing down the chain is flagged', () => {
  const docs = [doc({ id: 'a', documentYear: 2000 }), doc({ id: 'b', documentYear: 2010, label: 'Later deed' })];
  const parcels = [{ oldSurveyNumber: '12', mentions: [
    { sourceDocId: 'a', normalizedCents: 50 },
    { sourceDocId: 'b', normalizedCents: 80, sourceLabel: 'Later deed', extentValue: 80, extentUnit: 'cents' },
  ] }];
  assert.ok(codes(findRedFlags(matter(docs, { surveyExtent: { parcels } }), NOW)).includes('EXTENT_INCREASES'));
});

test('low stamp duty, short chain, patta mismatch and missing heirs', () => {
  const sale = doc({ id: 's', executionDate: '01.01.2015', documentYear: 2015, considerationAmount: { value: '10,00,000' },
    raw: { stamp: { stampDutyPaid: '20,000' } }, parties: [{ role: 'VENDOR', fullName: 'Meena' }] });
  const patta = doc({ id: 'pt', registryType: 'PATTA_CHITTA', raw: { holderNames: ['Old Owner'] } });
  const heirs = doc({ id: 'lh', registryType: 'LEGAL_HEIR_CERTIFICATE',
    raw: { deceasedName: 'Raman', dateOfDeath: '01.01.2010', heirs: [{ name: 'Meena' }, { name: 'Selvam' }] } });
  const m = matter([sale, patta, heirs], { titleChain: { meetsThirtyFiveYearRule: false, earliestYear: 2015, chain: [{ inFavourOf: 'New Buyer' }] } });
  const got = codes(findRedFlags(m, NOW));
  ['LOW_STAMP_DUTY', 'CHAIN_SHORT', 'PATTA_NAME_MISMATCH', 'HEIRS_NOT_JOINED', 'NO_EC'].forEach((c) => assert.ok(got.includes(c), c));
  const first = findRedFlags(m, NOW)[0];
  assert.strictEqual(first.severity, 'danger', 'serious flags sort first');
});

test('certificates join the deed group they belong to', () => {
  const { groupIntoMatters } = require('../src/pipeline/group-matters');
  const rec = (label, type, extraction) => ({ label, classification: { documentType: type }, extraction });
  const deedA = rec('a', 'SALE_DEED', { propertySchedules: [{ village: 'Pallavaram', oldSurveyNumber: '130/2' }], parties: [{ role: 'VENDOR', fullName: 'S. Gandhimathi' }] });
  const deedB = rec('b', 'SALE_DEED', { propertySchedules: [{ village: 'Sholinganallur', oldSurveyNumber: '342/1' }], parties: [{ role: 'VENDOR', fullName: 'K. Ramesh' }] });
  const ec = rec('ec', 'ENCUMBRANCE_CERTIFICATE', { surveyNumbersSearched: ['130/2'] });
  const patta = rec('patta', 'PATTA_CHITTA', { landRecords: [{ surveyNumber: '342', subDivision: '1' }] });
  const death = rec('death', 'DEATH_CERTIFICATE', { deceasedName: 'Gandhimathi S' });
  const stray = rec('stray', 'BUILDING_APPROVAL', {});
  const { matters } = groupIntoMatters([deedA, deedB, ec, patta, death, stray]);
  const groupOf = (label) => matters.find((g) => g.some((r) => r.label === label)).map((r) => r.label).sort();
  assert.deepStrictEqual(groupOf('ec'), ['a', 'death', 'ec']);
  assert.deepStrictEqual(groupOf('patta'), ['b', 'patta']);
  assert.deepStrictEqual(groupOf('stray'), ['stray'], 'no evidence and two properties: left on its own');

  const single = groupIntoMatters([deedA, stray]).matters;
  assert.strictEqual(single.length, 1, 'one property in the upload: the certificate joins it');
});
