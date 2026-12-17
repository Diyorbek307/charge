/**
 * A partner network never learns who the driver is: no name, phone or car in
 * its cabinet, its live stream, its reports or the replies to its commands —
 * only the driver's number. That is the contract with the networks and the
 * privacy policy. The admin still sees people, and a fleet its employees.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alertForNetwork, driverCode, eventForNetwork, sessionForNetwork } from '../server/networkView.js';

const PORT = 8400 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}/api`;
const NAME = 'Alisher Tursunov';
const CODE = driverCode('acc-driver');
const PAYME_KEY = 'green-payme-key-123';
let server;
let dataDir;

async function call(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}
const login = async (portal, l, p) => (await call('/auth/login', { method: 'POST', body: { portal, login: l, password: p } })).data.token;
const driver = () => login('driver', '+998901234567', 'Driver2026');
const operator = () => login('operator', 'operator@greencharge.uz', 'Operator2026'); // op-001
const admin = () => login('admin', 'admin@voli.uz', 'Admin2026');
const business = () => login('business', 'fleet@uzauto.uz', 'Business2026');

/** Everything the stream sends, as text. */
async function listen(token) {
  const { ticket } = (await call('/stream/ticket', { method: 'POST', token })).data;
  const ctrl = new AbortController();
  const res = await fetch(`${BASE}/stream?ticket=${ticket}`, { signal: ctrl.signal });
  assert.equal(res.status, 200);
  const heard = { text: '', close: () => ctrl.abort() };
  (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of res.body) heard.text += decoder.decode(chunk, { stream: true });
    } catch {
      /* aborted */
    }
  })();
  return heard;
}

let people;
/** The names and phones the admin sees are the ones a network must not. */
async function nobodyIn(payload, where) {
  if (!people) {
    const adm = await admin();
    const [state, report] = [(await call('/state', { token: adm })).data, (await call('/analytics', { token: adm })).data];
    people = new Set([NAME, ...state.sessions.map(s => s.user), ...report.customers.flatMap(c => [c.name, c.phone])].filter(x => x && x.length > 3));
    assert.ok(people.size > 5, 'the admin sees no people to compare with');
  }
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const p of people) assert.ok(!text.includes(p), `${where} shows «${p}»`);
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'oc-netpriv-'));
  server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DEMO_SIMULATION: 'false', DATABASE_URL: '', PUBLIC_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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

describe('a network sees a number, not a person', () => {
  test('the number is stable, differs between drivers and does not contain the id', () => {
    assert.match(CODE, /^Водитель №[0-9A-F]{6}$/);
    assert.equal(driverCode('acc-driver'), CODE);
    assert.notEqual(driverCode('acc-1'), driverCode('acc-2'));
  });

  test('a new private field on a record does not reach the network by itself', () => {
    const s = sessionForNetwork({ id: 'S-1', userId: 'acc-1', user: NAME, energy: 5, phone: '+998901112233', car: 'BYD', familyOwner: 'acc-9', shareToken: 't' });
    assert.deepEqual(s, { id: 'S-1', userId: 'acc-1', energy: 5, user: driverCode('acc-1') });
  });

  test('a charger’s own alert is unchanged; a driver’s report loses its author', () => {
    const own = { id: 'AL-1', message: 'x' };
    assert.deepEqual(alertForNetwork(own), own);
    assert.deepEqual(alertForNetwork({ ...own, reporter: NAME, reporterId: 'acc-1' }), { ...own, reporter: driverCode('acc-1') });
  });

  test('queue messages carry the number; the network’s own people keep their names', () => {
    const joined = { id: 'e1', type: 'queue.join', portal: 'driver', actor: NAME, message: `${NAME} встал в очередь · Hub · №1`, payload: {}, scope: { userId: 'acc-1' } };
    const seen = eventForNetwork(joined, () => NAME);
    assert.equal(seen.actor, driverCode('acc-1'));
    assert.equal(seen.message, `${driverCode('acc-1')} встал в очередь · Hub · №1`);
    assert.equal(seen.scope, undefined);
    const ready = { id: 'e2', type: 'queue.ready', portal: 'system', actor: 'Voli', message: `Hub: очередь подошла для ${NAME}`, payload: { userId: 'acc-1' } };
    assert.ok(!eventForNetwork(ready, () => NAME).message.includes(NAME));
    const ack = { id: 'e3', type: 'alert.ack', portal: 'operator', actor: 'Sardor Yusupov', message: 'ok', payload: {} };
    assert.equal(eventForNetwork(ack, () => null).actor, 'Sardor Yusupov');
  });

  test('a charge, a booking, a queue and a report leave only the number in the cabinet', async () => {
    const [drv, op] = [await driver(), await operator()];
    const stream = await listen(op);
    const own = (await call('/state', { token: op })).data.stations.filter(s => s.operatorId === 'op-001');
    const free = own.filter(s => s.connectors.some(c => c.status === 'available'));
    const st = free[0];
    const c = st.connectors.find(x => x.status === 'available');

    const booked = free.find(s => s.id !== st.id) ?? st;
    const slot = booked.connectors.find(x => x.status === 'available' && x.id !== c.id);
    const booking = await call(`/stations/${booked.id}/bookings`, { method: 'POST', token: drv, body: { connectorId: slot.id, minutes: 30, startsAt: new Date(Date.now() + 5 * 60_000).toISOString() } });
    assert.ok(booking.status < 300, JSON.stringify(booking.data));
    assert.equal((await call(`/stations/${st.id}/issues`, { method: 'POST', token: drv, body: { category: 'Не работает экран' } })).status, 200);
    assert.equal((await call(`/stations/${st.id}/community`, { method: 'POST', token: drv, body: { kind: 'broken' } })).status, 201);

    // A station with every connector busy takes a queue.
    const full = own.find(s => s.id !== st.id && s.id !== booked.id) ?? booked;
    for (const x of full.connectors) {
      if (x.status === 'available') await call(`/stations/${full.id}/connectors/${x.id}`, { method: 'POST', token: op, body: { status: 'offline' } });
    }
    const queued = await call(`/stations/${full.id}/queue`, { method: 'POST', token: drv });
    assert.equal(queued.status, 200, JSON.stringify(queued.data));

    const started = await call('/sessions/start', { method: 'POST', token: drv, body: { stationId: st.id, connectorId: c.id } });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    const id = started.data.session.id;

    const tick = await call(`/sessions/${id}/tick`, { method: 'POST', token: op });
    assert.equal(tick.data.session.user, CODE);
    const live = (await call('/state', { token: op })).data;
    assert.equal(live.sessions.find(s => s.id === id).user, CODE);
    assert.ok(live.bookings.some(b => b.user === CODE), 'the booking is missing');
    assert.ok(live.queues.some(q => q.user === CODE), 'the queue entry is missing');
    const alert = live.alerts.find(a => a.code === 'DRIVER_REPORT');
    assert.equal(alert.reporter, CODE);
    await nobodyIn(live, 'state during a charge');

    const acked = await call(`/alerts/${alert.id}/ack`, { method: 'POST', token: op });
    assert.equal(acked.data.alert.ack, true);
    const stopped = await call(`/sessions/${id}/stop`, { method: 'POST', token: op });
    assert.equal(stopped.status, 200, JSON.stringify(stopped.data));
    assert.equal(stopped.data.session.status, 'completed');
    assert.equal(stopped.data.transaction.user, CODE);
    await call(`/stations/${full.id}/queue`, { method: 'DELETE', token: drv });
    await new Promise(r => setTimeout(r, 400));

    await nobodyIn([tick.data, acked.data, stopped.data], 'a reply');
    await nobodyIn((await call('/state', { token: op })).data, 'state');
    const events = (await call('/events?limit=100', { token: op })).data;
    assert.ok(events.some(e => e.type === 'session.start' && e.actor === CODE), 'the start is missing from the feed');
    assert.ok(events.some(e => e.type === 'queue.join' && e.message.startsWith(CODE)), 'the queue is missing from the feed');
    await nobodyIn(events, 'events');
    await nobodyIn((await call('/notifications', { token: op })).data, 'notifications');
    assert.equal((await call('/eco/leaderboard', { token: op })).status, 403, 'the drivers’ leaderboard is open to a network');
    stream.close();
    assert.ok(stream.text.includes('session.start') && stream.text.includes('queue.join'), 'the stream was silent');
    await nobodyIn(stream.text, 'the live stream');

    // The same charge, seen by those who may know the person.
    assert.equal((await call('/state', { token: await admin() })).data.sessions.find(s => s.id === id).user, NAME);
    assert.equal((await call('/state', { token: drv })).data.sessions.find(s => s.id === id).user, NAME);
  });

  test('reports: numbers for the network, people for the admin, employees for their fleet', async () => {
    const mine = (await call('/analytics', { token: await operator() })).data;
    assert.ok(mine.customers.length > 0);
    for (const c of mine.customers) assert.deepEqual(Object.keys(c).sort(), ['energy', 'id', 'last', 'name', 'sessions', 'spent', 'stations']);
    await nobodyIn(mine, 'analytics');
    const all = (await call('/analytics', { token: await admin() })).data.customers;
    assert.ok(all.some(c => c.name === NAME && c.phone));
    const fleet = (await call('/analytics', { token: await business() })).data;
    assert.ok(fleet.employees.length > 0 && fleet.employees.every(e => e.name && !e.name.startsWith('Водитель №')));
  });

  test('the money trail of a network paid directly carries the number', async () => {
    const [drv, adm, op] = [await driver(), await admin(), await operator()];
    const set = await call('/admin/operators/op-001/payout', { method: 'PUT', token: adm, body: { mode: 'direct', payme: { merchantId: 'green', key: PAYME_KEY } } });
    assert.equal(set.status, 200, JSON.stringify(set.data));
    const { order } = (await call('/payments/topup', { method: 'POST', token: drv, body: { provider: 'payme', amount: 50000, operatorId: 'op-001' } })).data;
    const pay = (method, params) =>
      fetch(`${BASE}/payments/payme/op-001`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`Paycom:${PAYME_KEY}`).toString('base64')}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }).then(r => r.json());
    await pay('CreateTransaction', { amount: 50000 * 100, account: { order_id: order.id }, id: 'np-1', time: Date.now() });
    assert.equal((await pay('PerformTransaction', { id: 'np-1' })).result.state, 2);

    const trail = (await call('/operator/direct-settlement', { token: op })).data;
    assert.ok(trail.lines.some(l => l.user === CODE), 'the payment is missing');
    await nobodyIn(trail, 'the money trail');
    assert.ok((await call('/admin/direct-settlement', { token: adm })).data.lines.some(l => l.user === NAME));
  });
});
