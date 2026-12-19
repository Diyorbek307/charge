/**
 * Backups: a copy is checked against the live data as it is made, kept,
 * downloadable by the admin, encrypted for the trip off the server, and
 * readable by the restore script.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { seal, unseal, verify, inspect, backupLines, splitParts } from '../server/backupFormat.js';
import { FileStore, readWholeState } from '../server/store.js';

describe('backup format', () => {
  const lines = [
    backupLines.head('2026-12-19T00:00:00.000Z'),
    backupLines.doc({ __v: 7, stations: [{ id: 'st' }] }),
    backupLines.row('accounts', 1, '{"id":1}'),
    backupLines.row('accounts', 2, '{"id":2}'),
    backupLines.row('sessions', 1, '{"id":"s"}'),
    backupLines.row('wallets', 'acc-1', '{"balance":5}'),
  ];
  const expected = { accounts: 2, sessions: 1, wallets: 1, stations: 1, __v: 7 };
  const gz = zlib.gzipSync([...lines, backupLines.end({})].join('\n'));

  test('a sealed copy opens with its key and not with another', () => {
    const sealed = seal(gz, 'right key');
    assert.notDeepEqual(sealed.subarray(51, 60), gz.subarray(0, 9));
    assert.deepEqual(unseal(sealed, 'right key'), gz);
    assert.throws(() => unseal(sealed, 'wrong key'));
  });

  test('verify sees a copy that lost records or was cut short', async () => {
    assert.equal((await verify(gz, expected)).ok, true);
    const short = await verify(gz, { ...expected, accounts: 3 });
    assert.equal(short.ok, false);
    assert.match(short.missing.join(), /accounts: 2 из 3/);
    const cut = await verify(zlib.gzipSync(lines.join('\n')), expected);
    assert.equal(cut.ok, false);
    assert.match(cut.missing.join(), /обрывается/);
  });

  test('a copy from before the tables (one document) reads the same way', async () => {
    const old = zlib.gzipSync(JSON.stringify({ __v: 7, stations: [{ id: 'st' }], accounts: [{ id: 1 }, { id: 2 }], sessions: [{ id: 's' }], wallets: { 'acc-1': { balance: 5 } } }));
    const got = await inspect(old);
    assert.equal(got.whole, true);
    assert.equal(got.__v, 7);
    assert.deepEqual([got.counts.accounts, got.counts.sessions, got.counts.wallets, got.counts.stations], [2, 1, 1, 1]);
  });
});

const PORT = 9900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}/api`;
let server;
let dataDir;
before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'oc-backup-'));
  server = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DEMO_SIMULATION: 'false', DATABASE_URL: '' }, stdio: 'ignore' });
  for (let i = 0; i < 300; i++) {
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
  rmSync(dataDir, { recursive: true, force: true });
});

describe('backups on the server', () => {
  const admin = async () => (await (await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portal: 'admin', login: 'admin@voli.uz', password: 'Admin2026' }) })).json()).token;

  test('the admin takes a copy, sees it checked, downloads it, and the restore script reads it', async () => {
    const auth = { Authorization: `Bearer ${await admin()}` };
    const made = await fetch(`${BASE}/admin/backups`, { method: 'POST', headers: auth });
    assert.equal(made.status, 201);
    const { backup } = await made.json();
    assert.equal(backup.verified, true);
    assert.ok(backup.counts.accounts > 0 && backup.counts.stations > 0);

    const list = await (await fetch(`${BASE}/admin/backups`, { headers: auth })).json();
    assert.equal(list.backups[0].name, backup.name);

    const file = Buffer.from(await (await fetch(`${BASE}/admin/backups/${backup.name}`, { headers: auth })).arrayBuffer());
    const copy = await inspect(file);
    assert.equal(copy.whole, true);
    assert.equal(copy.counts.accounts, backup.counts.accounts);
    assert.ok(copy.counts.wallets > 0, 'the wallets are not in the copy');

    const path = join(dataDir, 'copy.ndjson.gz');
    writeFileSync(path, file);
    const out = execFileSync(process.execPath, ['scripts/restore-backup.mjs', path], { encoding: 'utf8' });
    assert.match(out, new RegExp(`accounts\\s+${backup.counts.accounts}`));
    assert.match(out, /Nothing written/);

    // Mailed in parts when big: sealed, cut into letters, joined again by the script.
    const parts = splitParts(seal(file, 'part-key'), 1000);
    assert.ok(parts.length > 1);
    parts.forEach((p, i) => writeFileSync(join(dataDir, `copy.voli.${String(i + 1).padStart(3, '0')}`), p));
    const joined = execFileSync(process.execPath, ['scripts/restore-backup.mjs', join(dataDir, 'copy.voli.001')], { encoding: 'utf8', env: { ...process.env, BACKUP_KEY: 'part-key' } });
    assert.match(joined, new RegExp(`${parts.length} part\\(s\\) joined`));
    assert.match(joined, new RegExp(`accounts\\s+${backup.counts.accounts}`));

    // Written into an empty place, the copy is the same state record for record.
    const target = mkdtempSync(join(tmpdir(), 'oc-restore-'));
    try {
      const done = execFileSync(process.execPath, ['scripts/restore-backup.mjs', path, '--yes'], { encoding: 'utf8', env: { ...process.env, DATA_DIR: target, DATABASE_URL: '' } });
      assert.match(done, /Written to file/);
      const state = await readWholeState(new FileStore(target));
      assert.equal(state.accounts.length, backup.counts.accounts);
      assert.equal(state.sessions.length, backup.counts.sessions);
      assert.equal(Object.keys(state.wallets).length, copy.counts.wallets);
      assert.ok(state.stations.length > 0);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  test('only the admin may see or take copies', async () => {
    assert.equal((await fetch(`${BASE}/admin/backups`)).status, 401);
    assert.equal((await fetch(`${BASE}/admin/backups`, { method: 'POST' })).status, 401);
  });
});
