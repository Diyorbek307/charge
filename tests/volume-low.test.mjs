/**
 * The team hears in time that the volume Voli bought at a network is running
 * out: once under a fifth left, once more when it is used up, never twice.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'voli-volume-low-'));
process.env.DATABASE_URL = '';
process.env.DEMO_SIMULATION = 'false';
const { db } = await import('../server/db.js');
await import('../server/api.js');
const { remindVolumeLow, MIN_KWH } = await import('../server/volume.js');
const { alertsStatus } = await import('../server/alerts.js');
await db.ready;

// A network of its own: the demo ones already have charges in these days.
const NET = 'op-low-test';
const start = new Date(Date.now() + 5 * 3600_000 - 3 * 86400_000).toISOString().slice(0, 10);
let n = 0;
const charge = kwh => db.insert('sessions', {
  id: `S-LOW-${++n}`, userId: 'acc-driver', operatorId: NET, stationName: 'Test', status: 'completed',
  start: new Date(Date.now() - 3600_000).toISOString(), end: new Date().toISOString(), energy: kwh, cost: 0,
});
const told = () => alertsStatus().recent.filter(a => /объём у сети/.test(a.title)).map(a => a.title);

test('volume running low is told once, and once more when used up', () => {
  db.data.operators.push({ id: NET, name: 'Low Test', status: 'active', volume: { on: true, period: 'month', price: 2000, start } });
  assert.equal(remindVolumeLow(), 0, 'a fresh volume is not low');
  charge(MIN_KWH * 0.85);
  assert.equal(remindVolumeLow(), 1);
  assert.equal(remindVolumeLow(), 0, 'not again for the same stage');
  charge(MIN_KWH * 0.2);
  assert.equal(remindVolumeLow(), 1);
  assert.equal(remindVolumeLow(), 0);
  assert.deepEqual(told(), ['Выкупленный объём у сети закончился', 'Выкупленный объём у сети заканчивается']);
});
