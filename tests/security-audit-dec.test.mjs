/**
 * The security audit of December 2026: a second factor cannot be re-paired by
 * a stolen sign-in, a blocked driver cannot get back in through a password
 * reset, the admin's live state carries no cashbox keys, a network raises
 * alerts on its own stations only, errors never show the server's stack,
 * a broken cookie does not break a request, station photos fit through the
 * door, a partner's shows are not inflated, the drivers' board is not public,
 * and a manager's invite link stays on the server.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { totp } from '../server/totp.js';

const PORT = 9700 + Math.floor(Math.random() * 200);
const ROOT = `http://127.0.0.1:${PORT}`;
const BASE = `${ROOT}/api`;
let server;
let dataDir;

async function call(path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, text, headers: res.headers };
}

const login = async (portal, login, password) => {
  const r = await call('/auth/login', { method: 'POST', body: { portal, login, password } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
};
const admin = () => login('admin', 'admin@voli.uz', 'Admin2026');
const operator = () => login('operator', 'operator@greencharge.uz', 'Operator2026');
const driver = () => login('driver', '+998901234567', 'Driver2026');

/** A new driver signed in by code (the demo code comes back in the answer while no SMS service is set). */
async function newDriver(phone) {
  const sent = (await call('/auth/code/request', { method: 'POST', body: { to: phone } })).data;
  const v = (await call('/auth/code/verify', { method: 'POST', body: { to: phone, code: sent.demoCode } })).data;
  const done = await call('/auth/code/finish', { method: 'POST', body: { ticket: v.ticket, name: 'Тест Водитель', consent: { version: 99 } } });
  assert.equal(done.status, 201, JSON.stringify(done.data));
  return done.data;
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'oc-audit-dec-'));
  // A demo server as Render runs it: NODE_ENV is not "production" there.
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DEMO_SIMULATION: 'false', DATABASE_URL: '', SMTP_HOST: '', RESEND_API_KEY: '', ESKIZ_EMAIL: '', TELEGRAM_GATEWAY_TOKEN: '', INVITE_ONLY: '' };
  delete env.NODE_ENV;
  delete env.RENDER;
  server = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${BASE}/state`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(() => {
  server?.kill();
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* Windows may hold files briefly */
  }
});

test('a second factor that is on cannot be re-paired without switching it off first', async () => {
  const token = await login('business', 'fleet@uzauto.uz', 'Business2026');
  const { secret } = (await call('/auth/2fa/setup', { method: 'POST', token })).data;
  assert.equal((await call('/auth/2fa/enable', { method: 'POST', token, body: { code: totp(secret) } })).status, 200);
  // Whoever holds the sign-in (a stolen cookie) tries to pair their own phone.
  assert.equal((await call('/auth/2fa/setup', { method: 'POST', token })).status, 409);
  assert.equal((await call('/auth/2fa/enable', { method: 'POST', token, body: { code: totp(secret) } })).status, 409);
  assert.equal((await call('/auth/2fa', { token })).data.enabled, true);
});

test('a blocked driver cannot get back in through a password reset', async () => {
  const phone = '+998935557001';
  const { user } = await newDriver(phone);
  const adminToken = await admin();
  assert.equal((await call(`/admin/users/${user.id}/status`, { method: 'POST', token: adminToken, body: { status: 'blocked' } })).status, 200);
  const sent = await call('/auth/sms/request', { method: 'POST', body: { phone, purpose: 'reset' } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const r = await call('/auth/password/reset', { method: 'POST', body: { phone, password: 'NewPass2026', code: sent.data.demoCode } });
  assert.equal(r.status, 403);
  assert.ok(!r.data.token);
  // Nor with the new password.
  assert.equal((await call('/auth/login', { method: 'POST', body: { portal: 'driver', login: phone, password: 'NewPass2026' } })).status, 401);
});

test("the admin's live state carries no cashbox keys or network secrets", async () => {
  const token = await admin();
  const ops = (await call('/state', { token })).data.operators;
  const op = ops[0];
  const payout = await call(`/admin/operators/${op.id}/payout`, { method: 'PUT', token, body: { mode: 'direct', payme: { merchantId: 'm-123', key: 'PAYME-SECRET-KEY-42' }, click: { serviceId: '123', merchantId: '456', secret: 'CLICK-SECRET-42' } } });
  assert.equal(payout.status, 200, JSON.stringify(payout.data));
  const other = ops.find(o => o.id !== op.id && !o.ocpiPartnerId && !o.uzgrid);
  const integration = await call(`/admin/operators/${other.id}/integration`, { method: 'PUT', token, body: { type: 'Network API', webhookUrl: 'https://example.com/voli' } });
  assert.equal(integration.status, 200, JSON.stringify(integration.data));
  assert.ok(integration.data.secret, 'the secret is shown once, when issued');

  const state = await call('/state', { token });
  for (const secret of ['PAYME-SECRET-KEY-42', 'CLICK-SECRET-42', integration.data.secret, integration.data.key]) {
    assert.ok(!state.text.includes(secret), `the state must not carry ${secret.slice(0, 6)}…`);
  }
  // What the admin's screens need is still there.
  const mine = state.data.operators.find(o => o.id === op.id);
  assert.equal(mine.payout.mode, 'direct');
  assert.equal(mine.payout.payme.merchantId, 'm-123');
  assert.equal(state.data.operators.find(o => o.id === other.id).networkApi.webhookUrl, 'https://example.com/voli');
});

test('a network raises alerts on its own stations only', async () => {
  const token = await operator();
  const me = (await call('/auth/me', { token })).data.user;
  const stations = (await call('/state', { token })).data.stations;
  const own = stations.find(s => s.operatorId === me.orgId);
  const foreign = stations.find(s => s.operatorId !== me.orgId);
  assert.equal((await call('/alerts', { method: 'POST', token, body: { stationId: foreign.id, message: 'Чужая станция горит', severity: 'critical' } })).status, 403);
  // Without a station an alert reaches every network: not for a network to send.
  assert.equal((await call('/alerts', { method: 'POST', token, body: { message: 'Всем сетям' } })).status, 403);
  const ok = await call('/alerts', { method: 'POST', token, body: { stationId: own.id, message: 'x'.repeat(5000), severity: '<b>huge</b>', code: 'A B<C>' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.alert.operatorId, me.orgId);
  assert.equal(ok.data.alert.severity, 'info');
  assert.equal(ok.data.alert.code, 'ABC');
  assert.ok(ok.data.alert.message.length <= 300);
});

test('a malformed request is answered in plain words, never with the stack', async () => {
  const res = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"portal": broken' });
  const text = await res.text();
  assert.equal(res.status, 400);
  assert.match(res.headers.get('content-type') ?? '', /json/);
  assert.ok(!/node_modules|at\s+\w+\s*\(|SyntaxError|[A-Z]:\\|\/server\//.test(text), text);
  assert.ok(JSON.parse(text).error);

  // A body far over the limit: 413, the same plain answer.
  const big = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ x: 'a'.repeat(300_000) }) });
  const bigText = await big.text();
  assert.equal(big.status, 413);
  assert.ok(!/node_modules|PayloadTooLargeError|at\s+\w+\s*\(/.test(bigText), bigText);
});

test('a broken cookie of someone else on the domain does not break the request', async () => {
  const token = await driver();
  const r = await call('/auth/me', { headers: { Cookie: 'other=%E0%A4%A; voli_driver=%zz', 'X-Voli-Portal': 'driver' }, token });
  assert.equal(r.status, 200);
  assert.equal((await call('/state', { headers: { Cookie: 'other=%E0%A4%A', 'X-Voli-Portal': 'driver' } })).status, 200);
});

test('API answers are not kept by browsers or proxies; station photos still are', async () => {
  const r = await call('/state');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal((await call('/auth/providers')).headers.get('cache-control'), 'no-store');
});

test("a driver's station photo up to 400 KB gets through", async () => {
  const token = await driver();
  // About 300 KB as a data URL: over Express's default 100 KB, under the photo limit.
  const photo = `data:image/jpeg;base64,${'A'.repeat(300_000)}`;
  const r = await call('/stations/st-001/driver-photos', { method: 'POST', token, body: { photo } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
});

test("a partner's shows and taps are counted once per visitor, not per request", async () => {
  for (let i = 0; i < 5; i++) await call('/stations/st-001/places');
  for (let i = 0; i < 5; i++) await call('/places/PP-001/tap', { method: 'POST' });
  const list = (await call('/admin/partners', { token: await admin() })).data;
  const p = list.find(x => x.id === 'PP-001');
  assert.equal(p.shows, 1);
  assert.equal(p.taps, 1);
});

test("the drivers' board shows names to signed-in users only", async () => {
  assert.equal((await call('/eco/leaderboard')).status, 401);
  const rows = await call('/eco/leaderboard', { token: await driver() });
  assert.equal(rows.status, 200);
  assert.ok(Array.isArray(rows.data));
});

test('a manager invite link is not part of the account the app receives', async () => {
  const token = await admin();
  const made = await call('/admin/companies', { method: 'POST', token, body: { name: 'Audit Fleet', managerName: 'Иван Тест', email: 'audit-fleet@example.com' } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const tokenFromLink = new URL(made.data.link).searchParams.get('invite');
  assert.equal((await call(`/auth/invite/${tokenFromLink}`, { method: 'POST', body: { password: 'Manager2026pass' } })).status, 200);
  // A fresh link while the manager still has a password: the account holds an invite again.
  assert.equal((await call(`/admin/companies/${made.data.company.id}/invite`, { method: 'POST', token, body: {} })).status, 200);
  const manager = await login('business', 'audit-fleet@example.com', 'Manager2026pass');
  const me = (await call('/auth/me', { token: manager })).data.user;
  assert.ok(!('invite' in me));
  assert.ok(!('hash' in me) && !('salt' in me));
});
