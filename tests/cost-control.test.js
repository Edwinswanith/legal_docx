const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { createCostEstimator, pagesOf } = require('../src/usage/estimate');
const { needsSecondReading, extractWithConsensus } = require('../src/pipeline/ingest');
const { createRunState } = require('../src/pipeline/run-state');
const { createTimings } = require('../src/pipeline/timings');
const PdfPages = require('../public/assets/pdf-pages');

const config = {
  models: { classify: 'gemini-3.8-flash', extract: 'gemini-3.1-pro-preview' },
  minReadings: 1,
  maxReadings: 2,
  usdToInr: 95,
};
const fixedNow = () => new Date('2026-12-15T00:00:00Z');

test('the estimate grows with pages and gives a range', () => {
  const est = createCostEstimator({ now: fixedNow });
  const small = est.estimate([{ pages: 10, size: 1 }], config);
  const big = est.estimate([{ pages: 50, size: 1 }], config);
  assert.ok(small.inrLow > 0 && small.inrLow < small.inrLikely && small.inrLikely < small.inrHigh);
  assert.ok(big.inrLikely > small.inrLikely);
  assert.strictEqual(big.totalPages, 50);
  // Measured on 15 Dec, 3.1 Pro: the same 27 pages cost ₹36.64 read twice and
  // ₹17.87 read once (adaptive). Both must fall in range; likely near the second.
  const pair = [{ pages: 10, size: 1 }, { pages: 17, size: 1 }];
  const twice = est.estimate(pair, { ...config, minReadings: 2 });
  assert.ok(twice.inrLow <= 36.64 && 36.64 <= twice.inrHigh, JSON.stringify(twice));
  const adaptive = est.estimate(pair, config);
  assert.ok(adaptive.inrLow <= 17.87 && 17.87 <= adaptive.inrHigh, JSON.stringify(adaptive));
  assert.ok(Math.abs(adaptive.inrLikely - 17.87) / 17.87 < 0.25, JSON.stringify(adaptive));
});

test('unknown page counts are guessed from file size and reported as guessed', () => {
  assert.strictEqual(pagesOf({ pages: null, size: 2500000 }), 10);
  assert.strictEqual(pagesOf({ pages: null, size: 10 }), 1);
  const e = createCostEstimator({ now: fixedNow }).estimate([{ pages: null, size: 2500000 }], config);
  assert.strictEqual(e.pagesGuessed, 1);
});

test('the estimate learns from actual cost and remembers it', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'est-')), 'f.json');
  const est = createCostEstimator({ filePath: file, now: fixedNow });
  est.record(200, 100); // actual twice the prediction
  assert.ok(est.factor() > 1.2);
  assert.strictEqual(createCostEstimator({ filePath: file }).factor(), est.factor());
  est.record(0, 100); // ignored
  est.record(1e9, 1); // bounded
  assert.ok(est.factor() <= 4);
});

const goodReading = {
  executionDate: '18 Aug 2011',
  documentNumber: '5311',
  documentYear: '2011',
  parties: [{ role: 'VENDOR', fullName: 'A' }, { role: 'PURCHASER', fullName: 'B' }],
  propertySchedules: [{ oldSurveyNumber: '1', extentValue: '2', extentUnit: 'Cents' }],
  citations: [{ field: 'executionDate', page: 1, quote: 'x' }],
};

test('a complete first reading is not read again', () => {
  assert.deepStrictEqual(needsSecondReading(goodReading, { pages: 10 }), []);
});

test('doubtful first readings are read again, with the reasons kept', () => {
  assert.ok(needsSecondReading({ ...goodReading, parties: [goodReading.parties[0]] }).includes('fewer than two parties'));
  assert.ok(needsSecondReading({ ...goodReading, executionDate: null }).includes('no execution date'));
  assert.ok(needsSecondReading(goodReading, { pages: 75 }).some((r) => /long document/.test(r)));
  assert.deepStrictEqual(needsSecondReading(goodReading, { pages: 50 }), []);
  assert.ok(needsSecondReading({ ...goodReading, notes: 'Page 4 is partly illegible' }).includes('the model noted unclear text'));
  // A schedule with no survey number is how the deed is written; re-reading won't change it.
  assert.deepStrictEqual(needsSecondReading({ ...goodReading, propertySchedules: [{ extentValue: '2', extentUnit: 'Cents' }] }), []);
  // A sub-cent extent is the classic "Acre 0.47 Cents" misread.
  assert.ok(needsSecondReading({ ...goodReading, propertySchedules: [{ oldSurveyNumber: '1', extentValue: '0.47', extentUnit: 'Cents' }] }).includes('a value looks misread'));
  assert.ok(needsSecondReading({ ...goodReading, parties: [{ fullName: 'A', panNumber: 'BAD' }, { fullName: 'B' }] }).includes('a value looks misread'));
});

function fakeAi(readings) {
  let i = 0;
  return {
    calls: () => i,
    models: {
      async generateContent() {
        const r = readings[Math.min(i, readings.length - 1)];
        i += 1;
        return { modelVersion: 'gemini-3.1-pro-preview', usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 }, text: JSON.stringify(r) };
      },
    },
  };
}
const file = { uri: 'files/x', mimeType: 'application/pdf' };

test('adaptive reading calls Gemini once for a clean deed and twice for a doubtful one', async () => {
  const clean = fakeAi([goodReading]);
  const a = await extractWithConsensus(clean, file, 'SALE_DEED', () => {}, null, { pages: 10 });
  assert.strictEqual(clean.calls(), 1);
  assert.strictEqual(a.consensus.runsRequested, 1);
  assert.deepStrictEqual(a.consensus.secondReadingReasons, []);

  const doubtful = fakeAi([{ ...goodReading, executionDate: null }, goodReading]);
  const b = await extractWithConsensus(doubtful, file, 'SALE_DEED', () => {}, null, { pages: 10 });
  assert.strictEqual(doubtful.calls(), 2);
  assert.strictEqual(b.consensus.runsSucceeded, 2);
  assert.ok(b.consensus.secondReadingReasons.includes('no execution date'));
});

test('a document skipped for budget is shown as not processed', () => {
  const run = createRunState({ timings: createTimings(null) });
  run.start([{ label: 'a' }, { label: 'b' }], 'x');
  run.fileEvent('b', 'skipped', { message: 'budget reached' });
  const b = run.get().files[1];
  assert.strictEqual(b.stage, 'skipped');
  assert.strictEqual(b.error, 'budget reached');
});

test('the browser page counter finds pages in plain and compressed PDFs', async () => {
  const plain = new TextEncoder().encode('%PDF-1.4 <</Type /Page>> <</Type /Page>> <</Type /Pages /Count 2>>');
  assert.strictEqual(await PdfPages.countPages(plain), 2);
  const inner = zlib.deflateSync(Buffer.from('<</Type/Page>> <</Type/Page>> <</Type/Page>>', 'latin1'));
  const pdf = Buffer.concat([
    Buffer.from(`%PDF-1.7\n<</Filter/FlateDecode/Length ${inner.length}/N 3/Type/ObjStm>>stream\n`, 'latin1'),
    inner,
    Buffer.from('\nendstream', 'latin1'),
  ]);
  assert.strictEqual(await PdfPages.countPages(new Uint8Array(pdf)), 3);
  assert.strictEqual(await PdfPages.countPages(new TextEncoder().encode('nothing')), null);
});
