const test = require('node:test');
const assert = require('node:assert');
const { logEvent, errorCode } = require('../src/obs/log');

test('log lines are JSON with only short scalar fields', () => {
  const lines = [];
  logEvent('gemini_usage', { step: 'extract', inputTokens: 10, usd: 0.02, text: 'x'.repeat(500), nested: { deed: 'secret' }, list: ['a'] },
    { write: (l) => lines.push(l), force: true });
  const row = JSON.parse(lines[0]);
  assert.strictEqual(row.event, 'gemini_usage');
  assert.strictEqual(row.inputTokens, 10);
  assert.strictEqual(row.text.length, 80);
  assert.ok(!('nested' in row) && !('list' in row));
});

test('nothing is written under the test runner unless forced', () => {
  const lines = [];
  logEvent('x', {}, { write: (l) => lines.push(l) });
  assert.strictEqual(lines.length, 0);
});

test('error codes carry no message text', () => {
  assert.strictEqual(errorCode(new Error('got status 503 for prompt about V. SUMATHI')), '503');
  assert.strictEqual(errorCode(new Error('RESOURCE_EXHAUSTED: quota')), 'RESOURCE_EXHAUSTED');
  assert.strictEqual(errorCode(new TypeError('Cannot read SUMATHI')), 'TypeError');
});
