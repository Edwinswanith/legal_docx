// End to end over HTTP with the real pipeline (classify → extract → consensus
// → matters → red flags → report → review page → Tamil report); only Gemini
// is a stand-in. Catches wiring breaks that the unit tests can't.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');
const { processBatch } = require('../src/pipeline/run-batch');
const { FileRunStore } = require('../src/runs/run-store');
const { createRunManager } = require('../src/runs/manager');
const { createTimings } = require('../src/pipeline/timings');
const { FileUserStore } = require('../src/auth/user-store');
const { hashPassword } = require('../src/auth/password');
const { createApp } = require('../server');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const quiet = { info() {}, warn() {}, error() {}, log() {} };

const SALE = {
  documentNumber: '500', documentYear: '2005', executionDate: '10.03.2005',
  parties: [{ role: 'VENDOR', fullName: 'S. GANDHIMATHI' }, { role: 'PURCHASER', fullName: 'P. SENTHILKUMAR' }],
  propertySchedules: [{ village: 'Pallavaram', oldSurveyNumber: '130/2', extentValue: '48', extentUnit: 'Cents' }],
  considerationAmount: { value: '10,00,000' },
  stamp: { stampDutyPaid: '20,000' },
  citations: [{ field: 'documentNumber', page: 1, quote: '500/2005' }],
};
const EC = {
  ecNumber: 'EC-1', periodFrom: '01.01.1995', periodTo: '31.12.2024', surveyNumbersSearched: ['130/2'],
  entries: [
    { serialNumber: 1, documentNumber: '500', documentYear: '2005', natureOfDocument: 'Sale', executants: 'S. GANDHIMATHI', claimants: 'P. SENTHILKUMAR' },
    { serialNumber: 2, documentNumber: '700', documentYear: '2010', natureOfDocument: 'Mortgage', registrationDate: '01.02.2010' },
  ],
};

// Answers like Gemini: classification by the uploaded file's name, then the extraction.
function fakeGemini() {
  const uploaded = new Map();
  let n = 0;
  const usageMetadata = { promptTokenCount: 1000, candidatesTokenCount: 500, totalTokenCount: 1500 };
  return {
    files: {
      upload: async ({ file }) => {
        n += 1;
        const meta = { name: `files/${n}`, uri: `uri-${n}`, mimeType: 'application/pdf', state: 'ACTIVE' };
        uploaded.set(meta.uri, path.basename(file));
        return meta;
      },
      get: async ({ name }) => ({ name, state: 'ACTIVE' }),
    },
    models: {
      generateContent: async ({ model, contents, config }) => {
        const uri = JSON.stringify(contents).match(/uri-\d+/)[0];
        const isEc = /ec/i.test(uploaded.get(uri));
        const classify = !config.responseSchema.properties.parties && !config.responseSchema.properties.entries;
        const body = classify
          ? { documentType: isEc ? 'ENCUMBRANCE_CERTIFICATE' : 'SALE_DEED', confidence: 'HIGH', reasoning: 'test' }
          : (isEc ? EC : SALE);
        return { text: JSON.stringify(body), usageMetadata, modelVersion: model };
      },
    },
  };
}

test('upload → real pipeline → red flags in report and review → Tamil report', async () => {
  const users = await new FileUserStore(path.join(tmp('us-'), 'users.json')).init();
  await users.create({ username: 'priya', passwordHash: await hashPassword('priya-password'), role: 'admin' });
  const ai = fakeGemini();
  const manager = createRunManager({
    store: await new FileRunStore(tmp('rs-')).init(),
    rootDir: tmp('runs-'),
    timings: createTimings(null),
    docTypeLabel: (id) => id,
    usdToInr: 95,
    processBatch: (files, opts) => processBatch(files, { ...opts, ai }),
    logger: quiet,
  });
  const translateReport = async (texts) => texts.map((t) => `தமிழ் ${t}`);
  const server = createApp({ store: users, secret: 'x'.repeat(40), logger: quiet, manager, translateReport }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const write = process.stdout.write;
  process.stdout.write = () => true; // the pipeline prints progress lines
  try {
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify({ username: 'priya', password: 'priya-password' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const headers = { cookie, 'X-Requested-With': 'fetch' };

    const form = new FormData();
    form.append('files', new Blob(['%PDF-1.4 <</Type /Page>>']), 'sale-deed.pdf');
    form.append('files', new Blob(['%PDF-1.4 <</Type /Page>>']), 'ec.pdf');
    const { id } = await (await fetch(`${base}/api/runs`, { method: 'POST', headers, body: form })).json();
    let state;
    for (let i = 0; i < 500; i += 1) {
      state = await (await fetch(`${base}/api/runs/${id}`, { headers })).json();
      if (state.status === 'done' || state.status === 'error') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.strictEqual(state.status, 'done', JSON.stringify(state.error));
    assert.strictEqual(state.matters.length, 1, 'the EC joined the deed');
    const [m] = state.matters;
    assert.ok(m.seriousRedFlags >= 1, 'unreleased mortgage is serious');
    assert.ok(state.usage.calls >= 4 && state.usage.inr > 0, 'every Gemini call metered and priced');

    const report = await fetch(`${base}/runs/${id}/reports/${m.matterId}.docx`, { headers });
    const xml = await (await JSZip.loadAsync(Buffer.from(await report.arrayBuffer()))).file('word/document.xml').async('string');
    const text = xml.replace(/<[^>]+>/g, '');
    assert.match(text, /POINTS REQUIRING ATTENTION/);
    assert.match(text, /Mortgage with no release/);
    assert.match(text, /stamp duty looks low/);

    const review = await (await fetch(`${base}/runs/${id}/review`, { headers })).text();
    assert.match(review, /Mortgage with no release/);

    const tamil = await (await fetch(`${base}/api/runs/${id}/reports/${m.matterId}/tamil`, { method: 'POST', headers })).json();
    assert.ok(tamil.url);
    assert.strictEqual((await fetch(`${base}${tamil.url}`, { headers })).status, 200);
  } finally {
    process.stdout.write = write;
    server.close();
  }
});
