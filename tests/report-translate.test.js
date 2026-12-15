const test = require('node:test');
const assert = require('node:assert');
const { tamilReportData, translatablePaths, reportHash, reportPrompt } = require('../src/translate/report-translate');

const data = () => ({
  referenceNo: 'MATTER-1', dateOfReport: '15 Dec 2026', vendors: 'S. GANDHIMATHI', surveyNo: '130/2',
  subtitle: 'Draft', clientPurchaser: 'P. SENTHILKUMAR', propertySchedule: 'Pallavaram', redFlags: '1. [Verify] No EC.',
  overallOpinion: 'Opinion', sections: { section1: 'One', section2: 'Two' },
  conclusion: [{ question: 'Q?', systemSuggested: 'Yes' }],
});

test('only the prose is translated; ids, names and survey numbers are kept', async () => {
  const paths = translatablePaths(data()).map((p) => p.join('.'));
  assert.ok(paths.includes('sections.section1') && paths.includes('conclusion.0.systemSuggested'));
  ['referenceNo', 'dateOfReport', 'vendors', 'surveyNo'].forEach((p) => assert.ok(!paths.includes(p), p));

  const original = { ...data(), overallOpinion: 'Vendor Aadhaar 2341 2341 2346' };
  const out = await tamilReportData(original, async (texts) => texts.map((t) => `TA ${t}`));
  assert.ok(out.sections.section2.startsWith('TA Two'));
  assert.ok(!JSON.stringify(out).includes('2341 2341 2346'), 'Aadhaar in the translation is masked');
  assert.strictEqual(out.conclusion[0].question.startsWith('TA Q?'), true);
  assert.strictEqual(out.referenceNo, 'MATTER-1');
  assert.strictEqual(out.language, 'ta');
  assert.match(out.labels.title, /LEGAL SCRUTINY REPORT/);
  assert.strictEqual(original.sections.section1, 'One', 'input not mutated');
});

test('a translator returning the wrong number of blocks is an error', async () => {
  const { translateTexts } = require('../src/translate/report-translate');
  const ai = { models: { generateContent: async () => ({ text: JSON.stringify({ texts: ['only one'] }), usageMetadata: {} }) } };
  await assert.rejects(translateTexts(ai, ['a', 'b']), /returned 1 blocks for 2/);
});

test('report hash ignores the date but not the content; the prompt carries the glossary', () => {
  assert.strictEqual(reportHash(data()), reportHash({ ...data(), dateOfReport: '1 Jan 2027' }));
  assert.notStrictEqual(reportHash(data()), reportHash({ ...data(), overallOpinion: 'Changed' }));
  assert.match(reportPrompt(['x'], [['Encumbrance Certificate', 'வில்லங்கச் சான்றிதழ்']]), /வில்லங்கச் சான்றிதழ்/);
});

test('a block whose numbers change is retried, and kept in English if still wrong', async () => {
  const { sameNumbers } = require('../src/translate/report-translate');
  assert.ok(sameNumbers('EC for 30 years, S.No. 130/2, ₹15,64,650', 'சான்று 30 ஆண்டு 130/2 ₹1564650'));
  assert.ok(!sameNumbers('at least 30 years', 'குறைந்தது 35 ஆண்டுகள்'));

  let round = 0;
  const flaky = async (texts) => {
    round += 1;
    return texts.map((t) => (t === 'Two' ? 'TA 35' : round === 1 && t === '1. [Verify] No EC.' ? 'TA 9. EC' : `TA ${t}`));
  };
  const out = await tamilReportData({ ...data(), sections: { section1: 'One', section2: 'Two' } }, flaky);
  assert.strictEqual(round, 2);
  assert.strictEqual(out.redFlags, 'TA 1. [Verify] No EC.', 'fixed on retry');
  assert.strictEqual(out.sections.section2, 'Two', 'still wrong: English kept');
  assert.deepStrictEqual(out.keptEnglish, ['sections.section2']);
});

test('PDF text runs pick a font per script and never draw an empty box', () => {
  const { fontRuns } = require('../src/pipeline/generate-pdf');
  const runs = fontRuns('₹2,520 (Tmt. S) காந்திமதி ≈ 1 → 2 ☃');
  assert.deepStrictEqual(runs.map((r) => r.family), ['latinext', 'latin', 'tamil', 'latin']);
  assert.strictEqual(runs[2].text, 'காந்திமதி ', 'the space stays with the Tamil word');
  assert.strictEqual(runs[3].text, '~ 1 -> 2 ?', 'substitutes, and ? for anything no font has');
});

test('the PDF is built from the same report data, in English and Tamil', async () => {
  const { generateReportPdf } = require('../src/pipeline/generate-pdf');
  const { TAMIL_LABELS } = require('../src/pipeline/report-labels');
  const base = { ...data(), sections: { section1: 'One', section2: 'Two', section3: 'Three', section4: 'Four', section5: 'Five' } };
  const en = await generateReportPdf(base);
  const ta = await generateReportPdf({ ...base, labels: TAMIL_LABELS, redFlags: '1. [சரிபார்க்க] வில்லங்கச் சான்றிதழ் இல்லை. ₹2,520' });
  [en, ta].forEach((pdf) => assert.strictEqual(pdf.subarray(0, 5).toString(), '%PDF-'));
  assert.ok(ta.length > en.length, 'Tamil font embedded');
});
