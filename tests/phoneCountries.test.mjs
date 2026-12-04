/**
 * Sign-in numbers: Uzbekistan as before, and the other countries the app's
 * country picker offers (src/lib/phoneCountries.ts) — only those.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.DATA_DIR ??= (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'oc-phone-'));
const { normalizePhone, PHONE_CODES } = await import('../server/sms.js');

test('Uzbek numbers in any spelling, as before', () => {
  for (const raw of ['+998 90 123-45-67', '901234567', '998901234567', '(90) 123 45 67']) assert.equal(normalizePhone(raw), '+998901234567', raw);
  assert.equal(normalizePhone('+998 90 123'), null);
});

test('another country of ours comes with its +, and only whole numbers', () => {
  assert.equal(normalizePhone('+7 701 123 45 67'), '+77011234567');
  assert.equal(normalizePhone('+90 501 234 56 78'), '+905012345678');
  assert.equal(normalizePhone('+82 10 1234 5678'), '+821012345678');
  assert.equal(normalizePhone('77011234567'), null, 'without the + it is not guessed');
  assert.equal(normalizePhone('+7 701 123'), null);
  assert.equal(normalizePhone('+371 2123 4567'), null, 'a country not on the list');
});

test('the server takes exactly the codes the app offers', () => {
  const app = readFileSync('src/lib/phoneCountries.ts', 'utf8');
  const offered = new Set([...app.matchAll(/dial: '(\d+)'/g)].map(m => m[1]));
  assert.deepEqual([...offered].sort(), Object.keys(PHONE_CODES).sort());
  for (const m of app.matchAll(/dial: '(\d+)'.*?len: \[(\d+), (\d+)\]/g)) assert.deepEqual(PHONE_CODES[m[1]], [Number(m[2]), Number(m[3])], `+${m[1]}`);
});
