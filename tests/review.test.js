const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');

const { parsePath, checkCorrection, applyCorrections, editableFields } = require('../src/review/corrections');
const { writeOutputs } = require('../src/pipeline/run-batch');
const { FileRunStore } = require('../src/runs/run-store');
const { createRunManager } = require('../src/runs/manager');
const { createTimings } = require('../src/pipeline/timings');
const { FileUserStore } = require('../src/auth/user-store');
const { hashPassword } = require('../src/auth/password');
const { createApp } = require('../server');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const quiet = { info() {}, warn() {}, error() {}, log() {} };

const extraction = () => ({
  documentNumber: '5311',
  documentYear: '2011',
  executionDate: '18 Aug 2011',
  parties: [{ role: 'VENDOR', fullName: 'S. GANDHIMATHI', panNumber: 'ABCDE1234F', aadhaarNumber: '2341 2341 2346' }, { role: 'PURCHASER', fullName: 'P. SENTHILKUMAR' }],
  propertySchedules: [{ oldSurveyNumber: '130/2', extentValue: '48', extentUnit: 'Cents', village: 'Pallavaram' }],
  citations: [{ field: 'propertySchedules[0].oldSurveyNumber', page: 3, quote: 'S.No.130/2' }],
});

// ---- corrections ----------------------------------------------------------------

test('only well-formed paths to existing plain fields can be corrected', () => {
  assert.deepStrictEqual(parsePath('parties[1].panNumber'), ['parties', 1, 'panNumber']);
  ['__proto__.x', 'constructor', 'parties[0].__proto__', 'citations[0].quote', 'a..b', 'parties[x]', ''].forEach((p) => {
    assert.strictEqual(parsePath(p), null, p);
  });
  const e = extraction();
  assert.ok(checkCorrection(e, 'parties[0].fullName', 'X').ok);
  assert.ok(!checkCorrection(e, 'parties[5].fullName', 'X').ok); // no such party
  assert.ok(!checkCorrection(e, 'parties[0]', 'X').ok); // not a plain field
  assert.ok(!checkCorrection(e, 'parties[0].fullName', { evil: 1 }).ok);
  assert.ok(!checkCorrection(e, 'parties[0].fullName', 'x'.repeat(3000)).ok);
});

test('corrections apply on a copy, latest wins, originals stay untouched', () => {
  const e = extraction();
  const out = applyCorrections(e, [
    { path: 'propertySchedules[0].oldSurveyNumber', value: '130/1' },
    { path: 'propertySchedules[0].oldSurveyNumber', value: '130/3' },
    { path: 'parties[0].panNumber', value: '' },
    { path: 'nonsense[9].x', value: 'ignored' },
  ]);
  assert.strictEqual(out.propertySchedules[0].oldSurveyNumber, '130/3');
  assert.strictEqual(out.parties[0].panNumber, null);
  assert.strictEqual(e.propertySchedules[0].oldSurveyNumber, '130/2');
  assert.strictEqual(e.parties[0].panNumber, 'ABCDE1234F');
  assert.strictEqual({}.x, undefined);
});

test('editable fields leave out citations', () => {
  const paths = editableFields(extraction()).map((f) => f.path);
  assert.ok(paths.includes('parties[1].fullName'));
  assert.ok(paths.includes('propertySchedules[0].extentUnit'));
  assert.ok(!paths.some((p) => p.startsWith('citations')));
});

// ---- the whole review flow over HTTP --------------------------------------------------

// A pipeline stand-in: writes one extraction record and the outputs, no Gemini.
async function fakeBatch(files, { outputDir, onProgress }) {
  const dir = path.join(outputDir, 'extractions');
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    sourceFile: files[0].file,
    label: files[0].label,
    classification: { documentType: 'SALE_DEED', confidence: 'HIGH' },
    extraction: extraction(),
    consensus: { runsRequested: 1, runsSucceeded: 1, disagreements: [{ path: 'propertySchedules[0].oldSurveyNumber', values: ['130/2', '130/1'] }] },
    validation: { warnings: [], errors: [], isClean: true },
    needsReview: true,
  };
  fs.writeFileSync(path.join(dir, `${record.label}.json`), JSON.stringify(record));
  onProgress(record.label, 'classified', { classification: record.classification });
  onProgress(record.label, 'done', {});
  return writeOutputs([record], outputDir);
}

async function reportText(file) {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  return (await zip.file('word/document.xml').async('string')).replace(/<[^>]+>/g, '');
}

test('a reviewer corrects a field, checks the document, rebuilds and approves the report', async () => {
  const users = await new FileUserStore(path.join(tmp('us-'), 'users.json')).init();
  await users.create({ username: 'priya', passwordHash: await hashPassword('priya-password'), role: 'admin' });
  const store = await new FileRunStore(tmp('rs-')).init();
  const manager = createRunManager({
    store, rootDir: tmp('runs-'), timings: createTimings(null), docTypeLabel: () => 'Sale Deed', usdToInr: 95, processBatch: fakeBatch, logger: quiet,
  });
  const server = createApp({ store: users, secret: 'x'.repeat(40), logger: quiet, manager }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify({ username: 'priya', password: 'priya-password' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const call = async (method, url, body) => {
      const res = await fetch(`${base}${url}`, { method, headers: { cookie, 'X-Requested-With': 'fetch', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const form = new FormData();
    form.append('files', new Blob(['%PDF-1.4 <</Type /Page>>']), 'deed.pdf');
    const { id } = await (await fetch(`${base}/api/runs`, { method: 'POST', headers: { cookie, 'X-Requested-With': 'fetch' }, body: form })).json();
    const runApi = `/api/runs/${id}`;
    for (let i = 0; i < 200 && (await call('GET', runApi)).body.status !== 'done'; i += 1) await new Promise((r) => setTimeout(r, 10));

    const docs = await call('GET', `${runApi}/documents`);
    const deed = docs.body.documents[0];
    const survey = deed.fields.find((f) => f.path === 'propertySchedules[0].oldSurveyNumber');
    assert.strictEqual(survey.flagged, true); // the readings disagreed here
    assert.strictEqual(deed.documentType, 'Sale Deed');
    assert.ok(!JSON.stringify(docs.body).includes('2341 2341 2346')); // Aadhaar masked in the workbench too
    assert.strictEqual(deed.fields.find((f) => f.path === 'parties[0].aadhaarNumber').value, 'XXXX XXXX 2346');
    assert.deepStrictEqual(survey.pages, [3]);

    // Approving before every document is checked is refused.
    assert.strictEqual((await call('POST', `${runApi}/review-status`, { status: 'in_review' })).status, 200);
    assert.strictEqual((await call('POST', `${runApi}/review-status`, { status: 'approved' })).status, 409);
    assert.strictEqual((await call('POST', `${runApi}/review-status`, { status: 'issued' })).status, 409); // can't skip a step

    // Correct, check, approve.
    assert.strictEqual((await call('PUT', `${runApi}/documents/deed/fields`, { path: '__proto__.polluted', value: 'x' })).status, 400);
    const fix = await call('PUT', `${runApi}/documents/deed/fields`, { path: 'propertySchedules[0].oldSurveyNumber', value: '130/1' });
    assert.strictEqual(fix.status, 200);
    assert.strictEqual(fix.body.correction.previous, '130/2');
    assert.strictEqual((await call('POST', `${runApi}/documents/deed/approve`, { approved: true })).status, 200);
    assert.strictEqual((await call('GET', `${runApi}/documents`)).body.review.needsRebuild, true);
    const approved = await call('POST', `${runApi}/review-status`, { status: 'approved' });
    assert.strictEqual(approved.status, 200);

    // The report now carries the correction and the approval, not the draft notice.
    const report = await reportText(path.join(manager.dirOf(id), 'Legal-Scrutiny-Report-MATTER-1.docx'));
    assert.match(report, /130\/1/);
    assert.match(report, /approved by priya/);
    assert.match(report, /1 extracted value\(s\) were corrected/);
    assert.doesNotMatch(report, /SYSTEM-GENERATED DRAFT/);

    // Locked while approved; the gold export carries the corrected value.
    assert.strictEqual((await call('PUT', `${runApi}/documents/deed/fields`, { path: 'documentYear', value: '2012' })).status, 409);
    const gold = await call('GET', `${runApi}/documents/deed/gold`);
    assert.strictEqual(gold.body._verified, true);
    assert.match(JSON.stringify(gold.body), /130\/1/);

    // Reopening restores the draft notice; the audit trail survives a reload.
    assert.strictEqual((await call('POST', `${runApi}/review-status`, { status: 'draft' })).status, 200);
    assert.match(await reportText(path.join(manager.dirOf(id), 'Legal-Scrutiny-Report-MATTER-1.docx')), /SYSTEM-GENERATED DRAFT/);
    const saved = await store.get(id);
    assert.strictEqual(saved.review.corrections.length, 1);
    assert.deepStrictEqual(saved.review.statusHistory.map((h) => h.to), ['in_review', 'approved', 'draft']);
  } finally {
    server.close();
  }
});

// ---- Tamil report ---------------------------------------------------------------------

test('Tamil report: made once per report version, with bilingual headings, cached and refreshed after changes', async () => {
  const users = await new FileUserStore(path.join(tmp('us-'), 'users.json')).init();
  await users.create({ username: 'priya', passwordHash: await hashPassword('priya-password'), role: 'admin' });
  await users.create({ username: 'ravi', passwordHash: await hashPassword('ravi-password'), role: 'user' });
  const store = await new FileRunStore(tmp('rs-')).init();
  const manager = createRunManager({
    store, rootDir: tmp('runs-'), timings: createTimings(null), docTypeLabel: () => 'Sale Deed', usdToInr: 95, processBatch: fakeBatch, logger: quiet,
  });
  let calls = 0;
  const translateReport = async (texts, { onUsage }) => {
    calls += 1;
    onUsage({ step: 'translate', model: 'gemini-3.8-flash', inputTokens: 100, outputTokens: 100, thinkingTokens: 0, totalTokens: 200, usd: 0.001, priced: true });
    return texts.map((t) => `தமிழ்: ${t}`);
  };
  const server = createApp({ store: users, secret: 'x'.repeat(40), logger: quiet, manager, translateReport }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const login = async (u, p) => (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify({ username: u, password: p }) })).headers.get('set-cookie').split(';')[0];
    const cookie = await login('priya', 'priya-password');
    const call = async (method, url, body, who = cookie) => {
      const res = await fetch(`${base}${url}`, { method, headers: { cookie: who, 'X-Requested-With': 'fetch', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const form = new FormData();
    form.append('files', new Blob(['%PDF-1.4 <</Type /Page>>']), 'deed.pdf');
    const { id } = await (await fetch(`${base}/api/runs`, { method: 'POST', headers: { cookie, 'X-Requested-With': 'fetch' }, body: form })).json();
    for (let i = 0; i < 200 && (await call('GET', `/api/runs/${id}`)).body.status !== 'done'; i += 1) await new Promise((r) => setTimeout(r, 10));

    // The report on screen, before any Tamil exists.
    const viewApi = `/api/runs/${id}/reports/MATTER-1`;
    const en = await call('GET', viewApi);
    assert.strictEqual(en.status, 200);
    assert.strictEqual(en.body.lang, 'en');
    assert.strictEqual(en.body.report.labels.title, 'LEGAL SCRUTINY REPORT');
    assert.ok(Array.isArray(en.body.flags) && en.body.flags.length > 0, 'red flags listed beside the report');
    assert.deepStrictEqual(en.body.allowedMoves, ['in_review']);
    assert.strictEqual(en.body.tamilReady, false);
    assert.ok(!JSON.stringify(en.body).includes('2341 2341 2346'), 'Aadhaar masked on screen');
    assert.strictEqual((await call('GET', `${viewApi}?lang=ta`)).status, 404);
    assert.strictEqual((await call('GET', viewApi, null, await login('ravi', 'ravi-password'))).status, 404, 'not ravi\'s run');
    const page = await fetch(`${base}/runs/${id}/reports/MATTER-1/view`, { headers: { cookie } });
    assert.strictEqual(page.status, 200);
    assert.match(await page.text(), /report-view\.js/);
    assert.strictEqual((await fetch(`${base}/runs/${id}/reports/MATTER-9/view`, { headers: { cookie } })).status, 404);
    const pdf = await fetch(`${base}/runs/${id}/reports/MATTER-1.pdf`, { headers: { cookie } });
    assert.strictEqual(pdf.status, 200);
    assert.strictEqual(pdf.headers.get('content-type'), 'application/pdf');
    assert.strictEqual(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    assert.strictEqual((await fetch(`${base}/runs/${id}/reports/MATTER-1/tamil.pdf`, { headers: { cookie } })).status, 404);

    const make = `/api/runs/${id}/reports/MATTER-1/tamil`;
    assert.strictEqual((await call('POST', `/api/runs/${id}/reports/../tamil`)).status, 404);
    assert.strictEqual((await call('POST', `/api/runs/${id}/reports/MATTER-9/tamil`)).status, 404);
    assert.strictEqual((await call('POST', make, null, await login('ravi', 'ravi-password'))).status, 404); // not ravi's run
    const first = await call('POST', make);
    assert.strictEqual(first.status, 200);
    assert.strictEqual(calls, 1);
    assert.strictEqual((await call('POST', make)).body.reused, true); // cached
    const ta = await call('GET', `${viewApi}?lang=ta`);
    assert.strictEqual(ta.status, 200);
    assert.match(ta.body.report.labels.title, /சட்ட ஆய்வு அறிக்கை/);
    assert.match(ta.body.report.sections.section1, /^தமிழ்: /);
    const taPdf = await fetch(`${base}/runs/${id}/reports/MATTER-1/tamil.pdf`, { headers: { cookie } });
    assert.strictEqual(taPdf.status, 200);
    assert.match(taPdf.headers.get('content-disposition'), /MATTER-1-Tamil\.pdf/);
    assert.strictEqual(calls, 1);

    const dl = await fetch(`${base}${first.body.url}`, { headers: { cookie } });
    assert.strictEqual(dl.status, 200);
    const file = path.join(tmp('ta-'), 'r.docx');
    fs.writeFileSync(file, Buffer.from(await dl.arrayBuffer()));
    const text = await reportText(file);
    assert.match(text, /சட்ட ஆய்வு அறிக்கை \/ LEGAL SCRUTINY REPORT/);
    assert.match(text, /தமிழ்: /);
    assert.match(text, /English report is the original/);
    assert.ok(!text.includes('2341 2341 2346'));
    assert.ok((await call('GET', `/api/runs/${id}`)).body.usage.byStep.translate, 'translation cost is recorded on the run');

    // A correction changes the English report, so the next request translates again.
    await call('PUT', `/api/runs/${id}/documents/deed/fields`, { path: 'propertySchedules[0].oldSurveyNumber', value: '130/1' });
    await call('POST', `/api/runs/${id}/rebuild`);
    assert.strictEqual((await call('POST', make)).body.reused, undefined);
    assert.strictEqual(calls, 2);
  } finally {
    server.close();
  }
});

// ---- Firm profile on the report ----------------------------------------------------

test('the firm profile is admin-only and becomes the letterhead of every download', async () => {
  const { createBrandingStore } = require('../src/branding/store');
  const users = await new FileUserStore(path.join(tmp('us-'), 'users.json')).init();
  await users.create({ username: 'priya', passwordHash: await hashPassword('priya-password'), role: 'admin' });
  await users.create({ username: 'ravi', passwordHash: await hashPassword('ravi-password'), role: 'user' });
  const manager = createRunManager({
    store: await new FileRunStore(tmp('rs-')).init(), rootDir: tmp('runs-'), timings: createTimings(null), docTypeLabel: () => 'Sale Deed', usdToInr: 95, processBatch: fakeBatch, logger: quiet,
  });
  const branding = await createBrandingStore({ filePath: path.join(tmp('brand-'), 'branding.json') });
  const server = createApp({ store: users, secret: 'x'.repeat(40), logger: quiet, manager, branding }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const login = async (u, p) => (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify({ username: u, password: p }) })).headers.get('set-cookie').split(';')[0];
    const admin = await login('priya', 'priya-password');
    const user = await login('ravi', 'ravi-password');
    const call = async (method, url, body, cookie = admin) => {
      const res = await fetch(`${base}${url}`, { method, headers: { cookie, 'X-Requested-With': 'fetch', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const form = new FormData();
    form.append('files', new Blob(['%PDF-1.4 <</Type /Page>>']), 'deed.pdf');
    const { id } = await (await fetch(`${base}/api/runs`, { method: 'POST', headers: { cookie: admin, 'X-Requested-With': 'fetch' }, body: form })).json();
    for (let i = 0; i < 200 && (await call('GET', `/api/runs/${id}`)).body.status !== 'done'; i += 1) await new Promise((r) => setTimeout(r, 10));

    // Everyone sees the profile; only admins change it.
    assert.strictEqual((await call('GET', '/api/branding', null, user)).body.companyName, 'Bizzzup');
    assert.strictEqual((await call('PUT', '/api/admin/branding', { companyName: 'Hacked' }, user)).status, 403);
    assert.strictEqual((await fetch(`${base}/settings`, { headers: { cookie: user }, redirect: 'manual' })).status, 403);
    assert.strictEqual((await call('PUT', '/api/admin/branding', { companyName: 'Lex', logo: 'data:image/png;base64,PHN2Zz4=' })).status, 400);

    const logo = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', 'brand', 'bizzzup-logo.png'));
    const saved = await call('PUT', '/api/admin/branding', { companyName: 'Lex Partners LLP', logo: `data:image/png;base64,${logo.toString('base64')}` });
    assert.strictEqual(saved.status, 200);
    assert.strictEqual(saved.body.logo, 'custom');
    const img = await fetch(`${base}${saved.body.logoUrl}`, { headers: { cookie: user } });
    assert.strictEqual(img.headers.get('content-type'), 'image/png');
    assert.strictEqual(img.headers.get('x-content-type-options'), 'nosniff');

    // An SVG logo is stored and served as a PNG.
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect width="40" height="40" fill="#123"/></svg>');
    const asSvg = await call('PUT', '/api/admin/branding', { companyName: 'Lex Partners LLP', logo: `data:image/svg+xml;base64,${svg.toString('base64')}` });
    assert.deepStrictEqual([asSvg.status, asSvg.body.logoSize], [200, { width: 1200, height: 400 }]);
    assert.strictEqual((await fetch(`${base}${asSvg.body.logoUrl}`, { headers: { cookie: user } })).headers.get('content-type'), 'image/png');
    assert.strictEqual((await call('PUT', '/api/admin/branding', { companyName: 'Lex Partners LLP', logo: `data:image/png;base64,${logo.toString('base64')}` })).status, 200, 'back to the PNG for the checks below');

    // The viewer, the Word file and the PDF all carry it — also for this earlier run.
    assert.strictEqual((await call('GET', `/api/runs/${id}/reports/MATTER-1`)).body.branding.companyName, 'Lex Partners LLP');
    const docx = await fetch(`${base}/runs/${id}/reports/MATTER-1.docx`, { headers: { cookie: admin } });
    const zip = await JSZip.loadAsync(Buffer.from(await docx.arrayBuffer()));
    const headerXml = await zip.file('word/header1.xml').async('string');
    assert.match(headerXml, /Lex Partners LLP/);
    assert.ok(Object.keys(zip.files).some((f) => f.startsWith('word/media/')), 'logo embedded');
    const pdf = Buffer.from(await (await fetch(`${base}/runs/${id}/reports/MATTER-1.pdf`, { headers: { cookie: admin } })).arrayBuffer());
    assert.strictEqual((pdf.toString('latin1').match(/\/Subtype \/Image/g) || []).length >= 1, true, 'logo embedded in the PDF');

    // No logo: name only, nothing embedded.
    await call('PUT', '/api/admin/branding', { companyName: 'Lex Partners LLP', logo: 'none' });
    const plain = await JSZip.loadAsync(Buffer.from(await (await fetch(`${base}/runs/${id}/reports/MATTER-1.docx`, { headers: { cookie: admin } })).arrayBuffer()));
    assert.ok(!Object.keys(plain.files).some((f) => f.startsWith('word/media/')));
    assert.strictEqual((await fetch(`${base}/branding/logo`, { headers: { cookie: admin } })).status, 404);
  } finally {
    server.close();
  }
});
