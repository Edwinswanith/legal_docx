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

const sharp = require('sharp');
const SVG = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80" width="200" height="80"><rect x="5" y="5" width="70" height="70" fill="#1d5aa0"/><text x="90" y="50" font-size="24" fill="#c83c28">LEX</text></svg>');
const svgWith = (inner) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">${inner}</svg>`);

test('logos are recognised by their bytes, not their name', async () => {
  assert.deepStrictEqual(imageInfo(LOGO), { mime: 'image/png', type: 'png', width: 351, height: 189 });
  assert.deepStrictEqual(imageInfo(JPEG), { mime: 'image/jpeg', type: 'jpg', width: 40, height: 20 });
  assert.strictEqual(imageInfo(SVG), null);
  const png = await parseLogoDataUrl(dataUrl(LOGO));
  assert.ok(png.ok && png.image.buffer.equals(LOGO), 'PNG is stored exactly as uploaded');
  assert.ok((await parseLogoDataUrl(dataUrl(JPEG, 'image/jpeg'))).ok);
  assert.match((await parseLogoDataUrl(dataUrl(Buffer.from('<script>alert(1)</script>')))).error, /not a valid PNG, JPEG, SVG or WebP/);
  assert.match((await parseLogoDataUrl('data:image/gif;base64,R0lGODlh')).error, /PNG, JPEG, SVG or WebP/);
  assert.match((await parseLogoDataUrl(dataUrl(Buffer.concat([LOGO, Buffer.alloc(1024 * 1024)])))).error, /1 MB/);
  assert.deepStrictEqual(fitInside({ width: 351, height: 189 }, 130, 38), { width: 71, height: 38 });
});

test('an SVG logo becomes a sharp transparent PNG of the same shape', async () => {
  const parsed = await parseLogoDataUrl(dataUrl(SVG, 'image/svg+xml'));
  assert.ok(parsed.ok, parsed.error);
  assert.strictEqual(parsed.converted, 'svg');
  assert.deepStrictEqual([parsed.image.mime, parsed.image.type], ['image/png', 'png']);
  assert.deepStrictEqual([parsed.image.width, parsed.image.height], [1200, 480], 'rendered large, aspect 200:80 kept');
  const meta = await sharp(parsed.image.buffer).metadata();
  assert.strictEqual(meta.hasAlpha, true);
  const corner = await sharp(parsed.image.buffer).extract({ left: 1190, top: 0, width: 1, height: 1 }).raw().toBuffer();
  assert.strictEqual(corner[3], 0, 'background stays transparent');
});

test('unsafe or broken SVGs are refused', async () => {
  const refuse = async (buf, pattern) => assert.match((await parseLogoDataUrl(dataUrl(buf, 'image/svg+xml'))).error, pattern);
  await refuse(svgWith('<script>alert(1)</script>'), /scripts/);
  await refuse(svgWith('<rect onload="alert(1)" width="5" height="5"/>'), /scripts/);
  await refuse(Buffer.from('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>'), /entities|valid/);
  await refuse(svgWith('<image xlink:href="file:///etc/passwd" width="10" height="10"/>'), /outside files/);
  await refuse(svgWith('<image href="https://example.com/a.png" width="10" height="10"/>'), /outside files/);
  await refuse(svgWith('<rect fill="url(http://example.com/x#g)" width="5" height="5"/>'), /outside files/);
  await refuse(svgWith('<foreignObject><div/></foreignObject>'), /foreignObject/);
  await refuse(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect'), /could not be read/);
  // Internal references and embedded images are fine.
  const ok = await parseLogoDataUrl(dataUrl(svgWith(`<defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs><rect fill="url(#g)" width="10" height="10"/><image href="data:image/png;base64,${LOGO.toString('base64')}" width="5" height="5"/>`), 'image/svg+xml'));
  assert.ok(ok.ok, ok.error);
});

test('a WebP logo becomes a PNG', async () => {
  const webp = await sharp({ create: { width: 300, height: 100, channels: 4, background: { r: 30, g: 90, b: 160, alpha: 0.5 } } }).webp().toBuffer();
  const parsed = await parseLogoDataUrl(dataUrl(webp, 'image/webp'));
  assert.ok(parsed.ok, parsed.error);
  assert.deepStrictEqual([parsed.converted, parsed.image.mime, parsed.image.width, parsed.image.height], ['webp', 'image/png', 300, 100]);
  assert.strictEqual((await sharp(parsed.image.buffer).metadata()).hasAlpha, true);
  const broken = Buffer.concat([webp.subarray(0, 20), Buffer.alloc(40)]);
  assert.match((await parseLogoDataUrl(dataUrl(broken, 'image/webp'))).error, /could not be read/);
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

  const custom = (await parseLogoDataUrl(dataUrl(JPEG, 'image/jpeg'))).image;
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
