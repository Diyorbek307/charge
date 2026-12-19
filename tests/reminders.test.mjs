// Reminders about money: a pay-later debt the day before it is due, once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore, readWholeState, writeWholeState } from '../server/store.js';

const PORT = 11200 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}/api`;
let server;
let dataDir;

async function start() {
  server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DEMO_SIMULATION: 'false', DATABASE_URL: '', REMINDER_FIRST_MS: '300' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${BASE}/state`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not start');
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  await new Promise(r => {
    server.once('exit', r);
    server.kill();
  });
}
const call = async (path, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${BASE}${path}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const driver = async () => (await call('/auth/login', { method: 'POST', body: { portal: 'driver', login: '+998901234567', password: 'Driver2026' } })).data.token;
const dueNotices = async token => (await call('/notifications', { token })).data.filter(e => e.type === 'credit.due');

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'oc-remind-'));
  await start();
  await stop();
  const doc = await readWholeState(new FileStore(dataDir));
  const now = Date.now();
  doc.creditDebts = [
    { id: 'CR-T1', userId: 'acc-driver', sessionId: 'S-T1', station: 'Test', amount: 50000, repaid: 10000, createdAt: new Date(now - 13 * 86400_000).toISOString(), dueAt: new Date(now + 12 * 3600_000).toISOString(), paidAt: null },
    { id: 'CR-T2', userId: 'acc-driver', sessionId: 'S-T2', station: 'Test', amount: 20000, repaid: 0, createdAt: new Date(now).toISOString(), dueAt: new Date(now + 14 * 86400_000).toISOString(), paidAt: null },
  ];
  await writeWholeState(new FileStore(dataDir), doc);
  await start();
});

after(async () => {
  await stop();
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* Windows may hold files briefly */
  }
});

test('a debt due tomorrow is reminded once, with what is left to pay; one due later is not', async () => {
  const token = await driver();
  let notes = [];
  for (let i = 0; i < 40 && !notes.length; i++) {
    await new Promise(r => setTimeout(r, 150));
    notes = await dueNotices(token);
  }
  assert.equal(notes.length, 1);
  assert.match(notes[0].message, /40[\s\u00a0]000 сум/);

  // Saved: a restart does not remind again.
  await new Promise(r => setTimeout(r, 800));
  await stop();
  const doc = await readWholeState(new FileStore(dataDir));
  assert.ok(doc.creditDebts.find(d => d.id === 'CR-T1').dueReminded);
  assert.ok(!doc.creditDebts.find(d => d.id === 'CR-T2').dueReminded);
  await start();
  await new Promise(r => setTimeout(r, 1200));
  assert.equal((await dueNotices(await driver())).length, 1);
});
