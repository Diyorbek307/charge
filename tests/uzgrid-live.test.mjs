/**
 * From the UZGRID sandbox to production: another journal, other tokens, other
 * stations. The sandbox ones leave every screen, the driver's token is
 * registered anew, and drivers see the live stations only once the admin opens them.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const PORT = 9100 + Math.floor(Math.random() * 300);
const HUB_PORT = PORT + 400;
const BASE = `http://127.0.0.1:${PORT}/api`;
const TESTER = '+998901234567';
let server;
let hubServer;
let dataDir;

/** One UZGRID environment: its own stations, journal and tokens. */
function environment(name, headSeq) {
  const env = { name, headSeq, tokens: new Set(), asked: [], starts: 0 };
  const r = express.Router();
  r.use(express.json());
  r.get('/stations', (_req, res) =>
    res.json({
      stations: [{
        station_id: `station-${name}`, name: `Pulse ${name}`, location: { lat: '41.3', lon: '69.2', address: 'Ташкент' },
        connectors: [
          { evse_uid: 'E1', evse_id: 'UZ*1', connector_id: 'C1', standard: 'IEC_62196_T2_COMBO', max_power_w: 60000, status: 'AVAILABLE', tariff_id: '3' },
          { evse_uid: 'E2', evse_id: 'UZ*2', connector_id: 'C1', standard: 'IEC_62196_T2', max_power_w: 22000, status: 'AVAILABLE', tariff_id: null },
        ],
      }],
      next_cursor: null,
    }));
  r.get('/tariffs/:id', (_req, res) => res.json({ currency: 'UZS', price_per_kwh: '2200' }));
  r.get('/events', (req, res) => {
    if (req.query.after !== undefined) env.asked.push(Number(req.query.after));
    res.json({ events: [], next_after: headSeq, has_more: false, head_seq: headSeq });
  });
  r.put('/tokens/:uid', (req, res) => { env.tokens.add(req.params.uid); res.json({}); });
  r.post('/commands/start-session', (req, res) => {
    if (!env.tokens.has(req.body.token_uid)) return res.status(404).json({ error: { code: 'not_found', message: 'Unknown token' } });
    env.starts++;
    res.status(202).json({ command_id: `cmd-${name}-${env.starts}`, status: 'pending' });
  });
  env.router = r;
  return env;
}
const sandbox = environment('sandbox', 5000);
const live = environment('live', 40);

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
const admin = () => login('admin', 'admin@voli.uz', 'Admin2026');
const driver = () => login('driver', TESTER, 'Driver2026');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}
const hubStations = async token => (await call('/state', { token })).data.stations.filter(s => s.operator === 'UZGRID').map(s => s.name);
const status = async () => (await call('/admin/uzgrid', { token: await admin() })).data;

async function start(path) {
  server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DEMO_SIMULATION: 'false', DATABASE_URL: '', PUBLIC_URL: '', TEST_LOGINS: TESTER, UZGRID_API_KEY: 'uzk_live_test', UZGRID_API_URL: `http://127.0.0.1:${HUB_PORT}${path}`, UZGRID_POLL_MS: '150' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await until(() => fetch(`${BASE}/state`).then(r => r.ok, () => false), 'the server', 30_000);
  await until(async () => (await status()).lastSync, 'the station list');
}
async function stop() {
  await sleep(1500); // the last write reaches the disk
  const gone = new Promise(r => server.once('exit', r));
  server.kill();
  await gone;
}

before(async () => {
  const app = express();
  app.use('/sandbox/api/v1', sandbox.router);
  app.use('/api/v1', live.router);
  await new Promise(r => (hubServer = app.listen(HUB_PORT, r)));
  dataDir = mkdtempSync(join(tmpdir(), 'oc-uzgrid-live-'));
  await start('/sandbox/api/v1');
});
after(() => {
  server?.kill();
  hubServer?.close();
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* Windows may hold files briefly */
  }
});

const startCharge = async (token, name) => {
  const st = (await call('/state', { token })).data.stations.find(s => s.name === name);
  return call('/sessions/start', { method: 'POST', token, body: { stationId: st.id, connectorId: st.connectors[0].id } });
};

describe('UZGRID: from the sandbox to production', () => {
  test('the sandbox is for testers and cannot be opened to drivers', async () => {
    assert.deepEqual(await hubStations(await driver()), ['Pulse sandbox']);
    assert.deepEqual(await hubStations(), []);
    const s = await status();
    assert.deepEqual([s.sandbox, s.open, s.testers, s.stations, s.connectors, s.priced], [true, false, 1, 1, 2, 1]);
    assert.equal((await call('/admin/uzgrid/open', { method: 'POST', token: await admin(), body: { open: true } })).status, 409);
    assert.equal((await startCharge(await driver(), 'Pulse sandbox')).status, 202);
    assert.equal(sandbox.tokens.size, 1);
  });

  test('production: the sandbox stations go, the journal and the tokens start anew, only testers see it', async () => {
    await stop();
    await start('/api/v1');
    const token = await driver();
    assert.deepEqual(await hubStations(token), ['Pulse live']);
    assert.deepEqual(await hubStations(await admin()), ['Pulse live']);
    assert.deepEqual(await hubStations(), [], 'drivers do not see it before the admin opens it');
    const s = await status();
    assert.deepEqual([s.sandbox, s.open, s.stations, s.connectors, s.priced, s.lastStart, s.error], [false, false, 1, 2, 1, null, null]);
    await until(() => live.asked.length, 'the journal');
    assert.ok(live.asked.every(n => n === live.headSeq), `asked the live journal after ${live.asked[0]}, the sandbox cursor`);
    assert.equal((await startCharge(token, 'Pulse live')).status, 202, 'the driver token was not registered in production');
    assert.equal(live.starts, 1);
  });

  test('the admin opens it to every driver and hides it again; it survives a restart', async () => {
    const open = async v => call('/admin/uzgrid/open', { method: 'POST', token: await admin(), body: { open: v } });
    assert.equal((await call('/admin/uzgrid/open', { method: 'POST', token: await driver(), body: { open: true } })).status, 403);
    assert.equal((await open(true)).data.open, true);
    assert.deepEqual(await hubStations(), ['Pulse live']);
    await stop();
    await start('/api/v1');
    assert.deepEqual(await hubStations(), ['Pulse live'], 'a restart keeps it open');
    assert.equal((await open(false)).data.open, false);
    assert.deepEqual(await hubStations(), []);
  });
});
