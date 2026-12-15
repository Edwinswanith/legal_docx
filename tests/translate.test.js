const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const { translateDocument, chunkRanges, translatePrompt, isDirection, DIRECTIONS } = require('../src/translate/translate');
const { buildTranslationDocument, writeTranslationDocx } = require('../src/translate/translation-docx');
const { createTranslationJobs } = require('../src/translate/jobs');
const { createTranslationRoutes, publicJobs } = require('../src/translate/routes');

// A fake Gemini client: answers each chunk with the pages its prompt asks for.
function fakeAi({ dropPage = null, badJsonForChunk = null } = {}) {
  const calls = [];
  return {
    calls,
    models: {
      async generateContent(req) {
        const prompt = req.contents.parts.map((p) => p.text || '').join('');
        const m = prompt.match(/pages? (\d+)(?: to (\d+))?/);
        const first = Number(m[1]);
        const last = Number(m[2] || m[1]);
        calls.push([first, last]);
        const pages = [];
        for (let p = first; p <= last; p += 1) if (p !== dropPage) pages.push({ page: p, text: `translated ${p}` });
        return {
          modelVersion: 'gemini-3.8-flash',
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
          text: badJsonForChunk === calls.length ? '{"pages":[{"page":' : JSON.stringify({ pages }),
        };
      },
    },
  };
}
const file = { uri: 'files/x', mimeType: 'application/pdf' };

test('pages are split into chunks that cover every page once', () => {
  assert.deepStrictEqual(chunkRanges(12, 5), [[1, 5], [6, 10], [11, 12]]);
  assert.deepStrictEqual(chunkRanges(1, 5), [[1, 1]]);
});

test('only the two supported directions are accepted', () => {
  assert.ok(isDirection('ta-en'));
  assert.ok(isDirection('en-ta'));
  assert.ok(!isDirection('toString'));
  assert.ok(!isDirection('en-fr'));
});

test('the prompt names the direction and the exact pages', () => {
  const p = translatePrompt(DIRECTIONS['ta-en'], 6, 10);
  assert.match(p, /pages 6 to 10/);
  assert.match(p, /from Tamil into English/);
  assert.match(translatePrompt(DIRECTIONS['en-ta'], 3, 3), /page 3 of/);
});

test('a document is translated chunk by chunk, in page order, with usage reported', async () => {
  const ai = fakeAi();
  const usage = [];
  const chunks = [];
  const r = await translateDocument(ai, file, { direction: 'ta-en', pageCount: 7, onUsage: (e) => usage.push(e), onChunk: (c) => chunks.push(c) });
  assert.deepStrictEqual(r.pages.map((p) => p.page), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepStrictEqual(r.missingPages, []);
  assert.strictEqual(r.model, 'gemini-3.8-flash'); // the resolved model, not the alias
  assert.strictEqual(usage.length, 2);
  assert.strictEqual(usage[0].step, 'translate');
  assert.deepStrictEqual(chunks.at(-1), { done: 2, total: 2 });
});

test('pages the model left out or cut off are reported missing, not invented', async () => {
  const dropped = await translateDocument(fakeAi({ dropPage: 3 }), file, { direction: 'en-ta', pageCount: 4 });
  assert.deepStrictEqual(dropped.missingPages, [3]);
  const cutOff = await translateDocument(fakeAi({ badJsonForChunk: 2 }), file, { direction: 'en-ta', pageCount: 7 });
  assert.deepStrictEqual(cutOff.missingPages, [6, 7]);
  assert.deepStrictEqual(cutOff.pages.map((p) => p.page), [1, 2, 3, 4, 5]);
});

test('with no page count, chunks continue until the document runs out', async () => {
  // A 7-page document: the fake answers only pages that exist.
  const ai = fakeAi();
  const real = ai.models.generateContent;
  ai.models.generateContent = async (req) => {
    const r = await real(req);
    const pages = JSON.parse(r.text).pages.filter((p) => p.page <= 7);
    return { ...r, text: JSON.stringify({ pages }) };
  };
  const r = await translateDocument(ai, file, { direction: 'ta-en', pageCount: null });
  assert.deepStrictEqual(r.pages.map((p) => p.page), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepStrictEqual(ai.calls, [[1, 5], [6, 10]]);
});

test('an unknown direction is refused before any call', async () => {
  const ai = fakeAi();
  await assert.rejects(translateDocument(ai, file, { direction: 'xx', pageCount: 2 }), /Unknown translation direction/);
  assert.strictEqual(ai.calls.length, 0);
});

test('the translation writes a .docx and flags missing pages in it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-'));
  const t = { label: 'Sale Deed', direction: 'ta-en', model: 'gemini-3.8-flash', pages: [{ page: 1, text: 'line one\nline two' }], missingPages: [2], generatedAt: '2026-12-15T00:00:00Z' };
  assert.ok(buildTranslationDocument(t));
  const out = await writeTranslationDocx(t, path.join(dir, 'a.docx'));
  assert.strictEqual(fs.readFileSync(out).subarray(0, 2).toString(), 'PK'); // a zip, i.e. a real .docx
});

test('jobs move from running to done or error, one entry per document and direction', () => {
  const jobs = createTranslationJobs();
  const id = jobs.start({ label: 'deed', direction: 'ta-en', startedBy: 'x' });
  assert.ok(jobs.isRunning());
  jobs.progress(id, { done: 1, total: 3 });
  assert.strictEqual(jobs.get(id).chunksDone, 1);
  jobs.finish(id, { fileName: 'f.docx', missingPages: [] });
  assert.ok(!jobs.isRunning());
  jobs.start({ label: 'deed', direction: 'ta-en', startedBy: 'x' });
  assert.strictEqual(jobs.list().length, 1); // retried, not duplicated
  jobs.list()[0].status = 'tampered';
  assert.strictEqual(jobs.list()[0].status, 'running');
});

// ---- HTTP ---------------------------------------------------------------------

function harness({ runStatus = 'done', fileStage = 'done', translate, scanExists = true } = {}) {
  const usage = [];
  const run = {
    get: () => ({ status: runStatus, files: [{ label: 'deed', stage: fileStage, pages: 3 }] }),
    addUsage: (e) => usage.push(e),
  };
  const jobs = createTranslationJobs();
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-out-'));
  const scan = path.join(outputDir, 'deed.pdf');
  if (scanExists) fs.writeFileSync(scan, '%PDF');
  let changes = 0;
  const app = express();
  app.use(createTranslationRoutes({
    requireUser: (req, _res, next) => { req.user = { username: 'tester' }; next(); },
    logger: { error() {} },
    prepareFile: async () => ({ ai: fakeAi(), file }),
    translate,
    // Only run "r1" exists (and is visible to this user).
    resolveRun: async (req) => (req.params.id === 'r1'
      ? { run, jobs, uploads: [{ label: 'deed', file: scan }], outputDir, onChange: () => { changes += 1; } }
      : null),
  }));
  app.get('/jobs', (_req, res) => res.json(publicJobs(jobs)));
  return { app, jobs, usage, changes: () => changes };
}

async function withServer(app, fn) {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
}

const post = (base, body, runId = 'r1') => fetch(`${base}/api/runs/${runId}/translate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function waitFor(fn, ms = 2000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('a finished document translates in the background and downloads as .docx', async () => {
  const { app, jobs, usage, changes } = harness();
  await withServer(app, async (base) => {
    const res = await post(base, { label: 'deed', direction: 'ta-en' });
    assert.strictEqual(res.status, 202);
    const { id } = await res.json();
    await waitFor(() => jobs.list()[0].status === 'done');
    assert.strictEqual(usage.length, 1);
    assert.strictEqual(usage[0].label, 'deed');
    const listed = await (await fetch(`${base}/jobs`)).json();
    assert.strictEqual(listed[0].key, id);
    assert.strictEqual(listed[0].fileName, undefined);
    assert.ok(changes() >= 2); // saved when started and when finished
    assert.strictEqual((await fetch(`${base}/runs/other/translations/${id}.docx`)).status, 404);
    const dl = await fetch(`${base}/runs/r1/translations/${id}.docx`);
    assert.strictEqual(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /Translation/);
  });
});

test('bad input, unfinished runs, failed documents and busy slots are refused', async () => {
  await withServer(harness().app, async (base) => {
    assert.strictEqual((await post(base, { label: 'deed', direction: 'en-fr' })).status, 400);
    assert.strictEqual((await post(base, { label: 'other', direction: 'ta-en' })).status, 404);
    assert.strictEqual((await post(base, { label: 'deed', direction: 'ta-en' }, 'someone-elses-run')).status, 404);
    assert.strictEqual((await fetch(`${base}/runs/r1/translations/..%2F..%2Fsecret.docx`)).status, 400);
    assert.strictEqual((await fetch(`${base}/runs/r1/translations/0123456789abcdef.docx`)).status, 404);
  });
  await withServer(harness({ scanExists: false }).app, async (base) => {
    assert.strictEqual((await post(base, { label: 'deed', direction: 'ta-en' })).status, 410); // deleted by retention
  });
  await withServer(harness({ runStatus: 'running' }).app, async (base) => {
    assert.strictEqual((await post(base, { label: 'deed', direction: 'ta-en' })).status, 409);
  });
  await withServer(harness({ fileStage: 'error' }).app, async (base) => {
    assert.strictEqual((await post(base, { label: 'deed', direction: 'ta-en' })).status, 409);
  });
  const never = () => new Promise(() => {});
  await withServer(harness({ translate: never }).app, async (base) => {
    assert.strictEqual((await post(base, { label: 'deed', direction: 'ta-en' })).status, 202);
    assert.strictEqual((await post(base, { label: 'deed', direction: 'en-ta' })).status, 409);
  });
});

test('a failed translation is reported without leaking the error detail', async () => {
  const { app, jobs } = harness({ translate: async () => { throw new Error('API key invalid: secret detail'); } });
  await withServer(app, async (base) => {
    await post(base, { label: 'deed', direction: 'ta-en' });
    await waitFor(() => jobs.list()[0].status === 'error');
    assert.doesNotMatch(jobs.list()[0].error, /secret/);
  });
});

// ---- glossary -----------------------------------------------------------------

test('glossary text is parsed, validated and saved', () => {
  const { createGlossaryStore, parseGlossaryText, SEED } = require('../src/translate/glossary');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gl-')), 'g.json');
  const store = createGlossaryStore(file);
  assert.strictEqual(store.list().length, SEED.length);
  const saved = store.save(parseGlossaryText('# comment\nVendor = விற்பவர்\n\n  Sale  Deed =  கிரையப் பத்திரம் '));
  assert.deepStrictEqual(saved, [['Vendor', 'விற்பவர்'], ['Sale Deed', 'கிரையப் பத்திரம்']]);
  assert.deepStrictEqual(createGlossaryStore(file).list(), saved); // persisted
  assert.throws(() => store.save(parseGlossaryText('Vendor')), /English = Tamil/);
  assert.throws(() => store.save(parseGlossaryText('Vendor = ')), /both/);
});

test('the glossary goes into the prompt in the right direction', () => {
  const terms = [['Vendor', 'விற்பவர்']];
  assert.match(translatePrompt(DIRECTIONS['en-ta'], 1, 2, terms), /Vendor → விற்பவர்/);
  assert.match(translatePrompt(DIRECTIONS['ta-en'], 1, 2, terms), /விற்பவர் → Vendor/);
  assert.doesNotMatch(translatePrompt(DIRECTIONS['ta-en'], 1, 2, []), /legal terms wherever/);
});
