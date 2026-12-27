/**
 * The Payme cashbox and our server around one top-up: Payme may ask us before
 * it takes the money, the team hears why a payment was refused, and the tax
 * details go with the receipt. A small fake Payme stands in for the real one.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 11600 + Math.floor(Math.random() * 90);
const PAYME_PORT = PORT + 100;
const BASE = `http://127.0.0.1:${PORT}/api`;
let server;
let payme;
let dataDir;

const receipts = new Map();
const seen = [];
let log = '';

async function call(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}
const driver = async () => (await call('/auth/login', { method: 'POST', body: { portal: 'driver', login: '+998901234567', password: 'Driver2026' } })).data.token;

before(async () => {
  payme = createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      seen.push({ auth: req.headers['x-auth'], ...body });
      const reply = r => res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...r }));
      if (body.method === 'receipts.create') {
        const id = `r${receipts.size + 1}`.padEnd(24, '0');
        receipts.set(id, { _id: id, state: 0, amount: body.params.amount });
        return reply({ result: { receipt: receipts.get(id) } });
      }
      const r = receipts.get(body.params?.id);
      if (!r) return reply({ error: { code: -31602, message: 'Чек не найден' } });
      if (body.method === 'receipts.check') return reply({ result: { state: r.state } });
      if (body.method === 'receipts.get') return reply({ result: { receipt: { ...r, card: { number: '860006******2532' }, payer: { phone: '998901112233' } } } });
      if (body.method === 'receipts.cancel') {
        if (r.state !== 4) r.state = 50;
        return reply({ result: { receipt: r } });
      }
      reply({ error: { code: -32601, message: 'no method' } });
    });
  }).listen(PAYME_PORT);

  dataDir = mkdtempSync(join(tmpdir(), 'oc-rcpt-'));
  server = spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DEMO_SIMULATION: 'false', DATABASE_URL: '', OSM_PLACES: 'false',
      PAYME_CASHBOX_ID: 'cashbox-1', PAYME_CASHBOX_KEY: 'secret-1', PAYME_API_URL: `http://127.0.0.1:${PAYME_PORT}/api`,
      RECEIPT_SWEEP_MS: '500', PAYME_IKPU: '11302999007000000', PAYME_PACKAGE_CODE: '1478222', PAYME_VAT_PERCENT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', d => (log += d));
  server.stderr.on('data', d => (log += d));
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${BASE}/state`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(() => {
  server?.kill();
  payme?.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows */ }
});

/** Payme asking our server about a payment, signed with a cashbox key (receipt states 1 and 3). */
async function rpc(method, params, key = 'secret-1') {
  const res = await fetch(`${BASE}/payments/payme`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`Paycom:${key}`).toString('base64')}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
  });
  return res.json();
}

test('a cashbox that asks our server before taking the money gets its answers, and the wallet grows once', async () => {
  const token = await driver();
  const balance = async () => (await call('/state', { token })).data.wallets['acc-driver'].balance;
  const start = await balance();
  const r = await call('/payments/topup', { method: 'POST', token, body: { provider: 'payme', amount: 5000 } });
  const receipt = receipts.get([...receipts.keys()].at(-1));
  const account = { order_id: r.data.order.id };

  // Another key opens nothing.
  assert.equal((await rpc('CheckPerformTransaction', { amount: 500000, account }, 'wrong')).error.code, -32504);

  assert.deepEqual((await rpc('CheckPerformTransaction', { amount: 500000, account })).result, { allow: true });
  receipt.state = 1;
  assert.equal((await rpc('CreateTransaction', { id: 'trx-1', time: Date.now(), amount: 500000, account })).result.state, 1);
  receipt.state = 3;
  assert.equal((await call(`/payments/order/${r.data.order.id}`, { token })).data.status, 'pending', 'the card is not charged yet');
  assert.equal((await rpc('PerformTransaction', { id: 'trx-1' })).result.state, 2);
  receipt.state = 4;
  assert.equal((await call(`/payments/order/${r.data.order.id}`, { token })).data.status, 'paid');
  assert.equal((await rpc('PerformTransaction', { id: 'trx-1' })).result.state, 2);
  assert.equal(await balance(), start + 5000);
});

test('the receipt is seen paid before the cashbox closes its transaction: credited once, and the close is answered', async () => {
  const token = await driver();
  const balance = async () => (await call('/state', { token })).data.wallets['acc-driver'].balance;
  const start = await balance();
  const r = await call('/payments/topup', { method: 'POST', token, body: { provider: 'payme', amount: 6000 } });
  const receipt = receipts.get([...receipts.keys()].at(-1));
  await rpc('CreateTransaction', { id: 'trx-2', time: Date.now(), amount: 600000, account: { order_id: r.data.order.id } });
  receipt.state = 4;
  assert.equal((await call(`/payments/order/${r.data.order.id}`, { token })).data.status, 'paid');
  assert.equal((await rpc('PerformTransaction', { id: 'trx-2' })).result.state, 2);
  assert.equal(await balance(), start + 6000);
});

test('a payment Payme cancels: the team is told why, without the card or the phone', async () => {
  const token = await driver();
  const start = (await call('/state', { token })).data.wallets['acc-driver'].balance;
  const r = await call('/payments/topup', { method: 'POST', token, body: { provider: 'payme', amount: 7000 } });
  const receipt = receipts.get([...receipts.keys()].at(-1));
  // Payme asked with a wrong sum and was refused by us: that is told too.
  assert.equal((await rpc('CheckPerformTransaction', { amount: 1, account: { order_id: r.data.order.id } })).error.code, -31001);
  receipt.state = 50;
  receipt.error = { code: -31630, message: { ru: 'Недостаточно средств', uz: 'Mablag‘ yetarli emas' } };
  for (let i = 0; i < 40 && !log.includes(`${r.data.order.id}, 7000 сум: Недостаточно средств`); i++) await new Promise(res => setTimeout(res, 100));
  assert.match(log, new RegExp(`${r.data.order.id}, 7000 сум: Недостаточно средств · -31630; ответ нашего сервера — CheckPerformTransaction: Неверная сумма \\(-31001\\); Payme спрашивал наш сервер: CheckPerformTransaction`));
  assert.doesNotMatch(log, /2532|998901112233/);
  assert.equal((await call('/state', { token })).data.wallets['acc-driver'].balance, start);
  const asked = () => seen.filter(s => s.method === 'receipts.get' && s.params.id === receipt._id).length;
  await new Promise(res => setTimeout(res, 1200));
  assert.equal(asked(), 1, 'asked once');
});

test('the tax details go with the receipt once they are set', () => {
  const create = seen.find(s => s.method === 'receipts.create' && s.params.amount === 500000);
  assert.deepEqual(create.params.detail, {
    receipt_type: 0,
    items: [{ title: 'Voli: зарядка электромобиля', price: 500000, count: 1, code: '11302999007000000', package_code: '1478222', vat_percent: 0 }],
  });
});
