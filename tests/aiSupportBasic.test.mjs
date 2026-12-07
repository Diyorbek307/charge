/**
 * The support helper without Claude answers the common questions in Russian,
 * Uzbek and English, and hands refunds and danger to a person.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let answerFor;
before(async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'oc-ai-basic-'));
  process.env.DATABASE_URL = '';
  delete process.env.ANTHROPIC_API_KEY;
  ({ answerFor } = await import('../server/aiSupport.js'));
});

const ask = text => answerFor([{ from: 'user', text }], 'u-test');

test('a wallet question is answered in any of the three languages', async () => {
  for (const q of ['Как пополнить кошелёк?', 'Hamyonni qanday to‘ldiraman?', "Hamyonni qanday to'ldiraman?", 'How do I top up my wallet?']) {
    const r = await ask(q);
    assert.equal(r.agent, 'payments', q);
    assert.equal(r.handoff, false, q);
    assert.match(r.reply, /Профиль → Кошелёк → Пополнить/, q);
  }
});

test('a forgotten password in Uzbek and English gets the reset steps', async () => {
  for (const q of ['Parolni unutdim', 'I forgot my password']) {
    const r = await ask(q);
    assert.equal(r.agent, 'account', q);
    assert.match(r.reply, /Забыли пароль/, q);
  }
});

test('refunds and danger go to a person', async () => {
  const refund = await ask('Pulni qaytaring, ikki marta yechildi');
  assert.equal(refund.handoff, true);
  assert.equal(refund.agent, 'payments');
  const fire = await ask('Stansiyada yong‘in!');
  assert.equal(fire.handoff, true);
  assert.match(fire.reply, /101/);
  const en = await ask('I want a refund');
  assert.equal(en.handoff, true);
});

test('«until» in English is not a question about the app language', async () => {
  const r = await ask('The station was busy until 9 pm');
  assert.notEqual(r.reply, 'Уведомления и язык меняются в Профиль → Настройки.');
});

test('a notification shows the start of a reply cut at a word', async () => {
  const { preview } = await import('../server/aiSupport.js');
  const long = 'Пополнить кошелёк: Профиль → Кошелёк → Пополнить, через Payme или Click. Деньги приходят сразу после оплаты.';
  const p = preview(long);
  assert.ok(p.endsWith('…'));
  assert.ok(p.length <= 81);
  assert.ok(long.startsWith(p.slice(0, -1)));
  assert.match(p, /\S…$/);
  assert.equal(preview('Коротко'), 'Коротко');
});
