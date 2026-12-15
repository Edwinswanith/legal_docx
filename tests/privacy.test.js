const test = require('node:test');
const assert = require('node:assert');
const { aadhaarChecksumOk, maskAadhaar, maskAadhaarInText } = require('../src/privacy/aadhaar');

// 234123412346 is the commonly used Verhoeff-valid Aadhaar test number.
const VALID = '234123412346';

test('Aadhaar checksum accepts a valid number and rejects a one-digit change', () => {
  assert.ok(aadhaarChecksumOk(VALID));
  assert.ok(aadhaarChecksumOk('2341 2341 2346'));
  assert.ok(!aadhaarChecksumOk('234123412345'));
  assert.ok(!aadhaarChecksumOk('134123412346')); // cannot start with 0 or 1
});

test('masking keeps only the last four digits', () => {
  assert.strictEqual(maskAadhaar('2341 2341 2346'), 'XXXX XXXX 2346');
  assert.strictEqual(maskAadhaar('234123412346'), 'XXXX XXXX 2346');
  assert.strictEqual(maskAadhaar('23412341'), 'XXXX2341'); // misread: still masked
  assert.strictEqual(maskAadhaar(''), '');
  assert.strictEqual(maskAadhaar(null), null);
});

test('only checksum-valid numbers are masked inside free text', () => {
  const text = `Aadhaar No. 2341 2341 2346, Document No. 123456789012, survey 5311/2011`;
  const masked = maskAadhaarInText(text);
  assert.match(masked, /XXXX XXXX 2346/);
  assert.match(masked, /123456789012/); // not a valid Aadhaar -> untouched
  assert.match(masked, /5311\/2011/);
});

test('a 12-digit number right after an Aadhaar label is masked even if its checksum fails', () => {
  assert.strictEqual(maskAadhaarInText('AADHAAR NO.764064004451)'), 'AADHAAR NO.XXXX XXXX 4451)');
  assert.strictEqual(maskAadhaarInText('ஆதார் எண்: 2341 2341 2345'), 'ஆதார் எண்: XXXX XXXX 2345');
  assert.strictEqual(maskAadhaarInText('Document No. 234123412345 of 2011'), 'Document No. 234123412345 of 2011');
});
