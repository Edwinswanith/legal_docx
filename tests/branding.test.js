const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { imageInfo, parseLogoDataUrl, fitInside } = require('../src/branding/image');
const { createBrandingStore, createMemoryBrandingStore, checkCompanyName } = require('../src/branding/store');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const LOGO = fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', 'brand', 'bizzzup-logo.png'));
const dataUrl = (buf, mime = 'image/png') => `data:${mime};base64,${buf.toString('base64')}`;
// Smallest valid JPEG header with a SOF0 frame of 40 × 20.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x14, 0x00, 0x28, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]);

test('logos are recognised by their bytes, not their name', () => {
  assert.deepStrictEqual(imageInfo(LOGO), { mime: 'image/png', type: 'png', width: 351, height: 189 });
  assert.deepStrictEqual(imageInfo(JPEG), { mime: 'image/jpeg', type: 'jpg', width: 40, height: 20 });
  assert.strictEqual(imageInfo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.ok(parseLogoDataUrl(dataUrl(LOGO)).ok);
  assert.ok(parseLogoDataUrl(dataUrl(JPEG, 'image/jpeg')).ok);
  assert.match(parseLogoDataUrl(dataUrl(Buffer.from('<script>alert(1)</script>'))).error, /not a valid PNG or JPEG/);
  assert.match(parseLogoDataUrl('data:image/svg+xml;base64,PHN2Zz4=').error, /PNG or JPEG/);
  assert.match(parseLogoDataUrl(dataUrl(Buffer.concat([LOGO, Buffer.alloc(1024 * 1024)]))).error, /1 MB/);
  assert.deepStrictEqual(fitInside({ width: 351, height: 189 }, 130, 38), { width: 71, height: 38 });
});

test('company names are trimmed and checked', () => {
  assert.deepStrictEqual(checkCompanyName('  Lex   Partners  LLP '), { ok: true, value: 'Lex Partners LLP' });
  assert.ok(!checkCompanyName('').ok);
  assert.ok(!checkCompanyName('x'.repeat(121)).ok);
  assert.ok(!checkCompanyName('Bad\u0007Name').ok);
  assert.ok(checkCompanyName('சட்ட நிறுவனம்').ok, 'Tamil names are fine');
});

async function exercise(makeStore) {
  const store = await makeStore();
  assert.strictEqual(store.get().companyName, 'Bizzzup', 'Bizzzup by default');
  assert.strictEqual(store.get().logoKind, 'default');
  assert.strictEqual(store.get().logo.width, 351);

  const custom = parseLogoDataUrl(dataUrl(JPEG, 'image/jpeg')).image;
  assert.ok((await store.update({ companyName: 'Lex Partners', logo: custom }, 'priya')).ok);
  assert.strictEqual(store.get().logoKind, 'custom');
  assert.strictEqual(store.get().logo.mime, 'image/jpeg');
  assert.strictEqual(store.get().updatedBy, 'priya');

  // Survives a restart.
  const reloaded = await makeStore();
  assert.strictEqual(reloaded.get().companyName, 'Lex Partners');
  assert.ok(reloaded.get().logo.buffer.equals(JPEG));

  await reloaded.update({ companyName: 'Lex Partners', logo: 'keep' }, 'priya');
  assert.strictEqual(reloaded.get().logoKind, 'custom', 'keep leaves the logo alone');
  await reloaded.update({ companyName: 'Lex Partners', logo: 'none' }, 'priya');
  assert.strictEqual(reloaded.get().logo, null);
  await reloaded.update({ companyName: 'Bizzzup', logo: 'default' }, 'priya');
  assert.strictEqual(reloaded.get().logoKind, 'default');
  assert.ok(!(await reloaded.update({ companyName: ' ' }, 'priya')).ok, 'an empty name is refused');
  assert.strictEqual(reloaded.get().companyName, 'Bizzzup', 'a refused change changes nothing');
}

test('the profile is kept in a file and survives a restart', async () => {
  const filePath = path.join(tmp('brand-'), 'branding.json');
  await exercise(() => createBrandingStore({ filePath }));
});

test('the profile is kept in Postgres when there is a database', async () => {
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  const pool = new Pool();
  await exercise(() => createBrandingStore({ pool }));
});

test('the in-memory profile starts at the default', () => {
  assert.strictEqual(createMemoryBrandingStore().get().companyName, 'Bizzzup');
});
