/**
 * Storage durability: data written through the API must survive a restart.
 *
 * Runs the real server against PGlite — a genuine Postgres compiled to WASM —
 * stored in a temp directory, so the Postgres code path is exercised without a
 * database server or Docker.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'oc-pg-'));
const DATABASE_URL = `pglite://${dataDir.replace(/\\/g, '/')}`;

async function boot(port) {
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, DEMO_SIMULATION: 'false', PORT: String(port), DATABASE_URL, DATA_DIR: '' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  child.stdout.on('data', d => (log += d));
  child.stderr.on('data', d => (log += d));
  const base = `http://127.0.0.1:${port}/api`;
  // PGlite starts slowly when the whole suite is running: up to 45 s, like the other suites.
  for (let i = 0; i < 450; i++) {
    try {
      if ((await fetch(`${base}/state`)).ok) return { child, base, log: () => log };
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server did not start:\n${log}`);
}

async function stop(child) {
  const exited = new Promise(r => child.once('exit', r));
  child.send('shutdown');
  await Promise.race([exited, new Promise(r => setTimeout(r, 8000))]);
}

async function json(base, path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

after(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* PGlite may still hold files briefly on Windows */
  }
});

test('data and sessions survive a server restart on Postgres', async () => {
  const port = 5100 + Math.floor(Math.random() * 400);

  const first = await boot(port);
  assert.match(first.log(), /pglite/, 'server did not use the postgres store');
  const login = await json(first.base, '/auth/login', {
    method: 'POST',
    body: { portal: 'driver', login: '+998901234567', password: 'Driver2026' },
  });
  const token = login.data.token;
  const before = (await json(first.base, '/state', { token })).data.wallets['acc-driver'].balance;
  assert.equal((await json(first.base, '/wallet/topup', { method: 'POST', token, body: { amount: 12345 } })).status, 200);
  await stop(first.child);

  const second = await boot(port + 1);
  const me = await json(second.base, '/auth/me', { token });
  assert.equal(me.status, 200, 'token did not survive the restart');
  const after = (await json(second.base, '/state', { token })).data.wallets['acc-driver'].balance;
  assert.equal(after, before + 12345, 'top-up was lost across the restart');
  await stop(second.child);
});

/** Puts the store back into an old format: the whole state as one document, no rows. */
async function makeLegacy(edit, { jsonb = false } = {}) {
  const { PGlite } = await import('@electric-sql/pglite');
  const zlib = await import('node:zlib');
  const { PostgresStore, readWholeState, TABLES } = await import('../server/store.js');
  const store = new PostgresStore(DATABASE_URL);
  const state = await readWholeState(store);
  await store.close();
  edit(state);
  const pg = new PGlite(dataDir);
  for (const [name, def] of Object.entries(TABLES)) await pg.query(`DELETE FROM onecharge_${def.table ?? name}`);
  await pg.query('DELETE FROM onecharge_doc');
  if (jsonb) await pg.query('INSERT INTO onecharge_state (id, doc) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET doc = EXCLUDED.doc', [JSON.stringify(state)]);
  else await pg.query('INSERT INTO onecharge_doc (id, gz, size) VALUES (1, $1, $2)', [zlib.gzipSync(JSON.stringify(state)), 1]);
  await pg.close();
}

async function tablesNow() {
  const { PGlite } = await import('@electric-sql/pglite');
  const zlib = await import('node:zlib');
  const pg = new PGlite(dataDir);
  const doc = JSON.parse(zlib.gunzipSync(Buffer.from((await pg.query('SELECT gz FROM onecharge_doc WHERE id = 1')).rows[0].gz)).toString('utf8'));
  const wallet = (await pg.query(`SELECT doc FROM onecharge_wallets WHERE key = 'acc-driver'`)).rows[0]?.doc;
  const driver = (await pg.query(`SELECT doc FROM onecharge_accounts WHERE portal = 'driver' AND login = '+998901234567'`)).rows[0]?.doc;
  const kept = (await pg.query(`SELECT meta FROM onecharge_backups WHERE name LIKE 'voli-before-tables-%'`)).rows.map(r => r.meta);
  await pg.close();
  return { doc, wallet, driver, kept };
}

test('a whole-document database moves into the tables once, after a kept copy', async () => {
  const port = 5600 + Math.floor(Math.random() * 300);
  await makeLegacy(state => (state.wallets['acc-driver'].balance = 777_777));

  const server = await boot(port);
  assert.match(server.log(), /moved into tables/);
  const token = (await json(server.base, '/auth/login', { method: 'POST', body: { portal: 'driver', login: '+998901234567', password: 'Driver2026' } })).data.token;
  assert.equal((await json(server.base, '/state', { token })).data.wallets['acc-driver'].balance, 777_777, 'the old document was not read');
  assert.equal((await json(server.base, '/wallet/topup', { method: 'POST', token, body: { amount: 1000 } })).status, 200);
  await stop(server.child);

  const now = await tablesNow();
  assert.equal(now.doc.__store, 2, 'the document was not marked as split');
  assert.ok(!('wallets' in now.doc) && !('accounts' in now.doc), 'the big collections stayed in the document');
  assert.equal(now.wallet?.balance, 778_777, 'the wallet row is not up to date');
  assert.ok(now.driver?.id, 'the account row is missing');
  assert.equal(now.kept.length, 1, 'no copy of the old document was kept');
  assert.equal(now.kept[0].keep, true, 'the kept copy would be rotated away');

  // A second start reads the tables and moves nothing again.
  const again = await boot(port + 1);
  assert.doesNotMatch(again.log(), /moved into tables/);
  const t2 = (await json(again.base, '/auth/login', { method: 'POST', body: { portal: 'driver', login: '+998901234567', password: 'Driver2026' } })).data.token;
  assert.equal((await json(again.base, '/state', { token: t2 })).data.wallets['acc-driver'].balance, 778_777);
  await stop(again.child);
  assert.equal((await tablesNow()).kept.length, 1);
});

test('the oldest jsonb format is read and moved into the tables too', async () => {
  const port = 5300 + Math.floor(Math.random() * 300);
  await makeLegacy(state => (state.wallets['acc-driver'].balance = 555_555), { jsonb: true });
  const server = await boot(port);
  const token = (await json(server.base, '/auth/login', { method: 'POST', body: { portal: 'driver', login: '+998901234567', password: 'Driver2026' } })).data.token;
  assert.equal((await json(server.base, '/state', { token })).data.wallets['acc-driver'].balance, 555_555, 'the old jsonb copy was not read');
  await stop(server.child);
  const now = await tablesNow();
  assert.equal(now.doc.__store, 2);
  assert.equal(now.wallet?.balance, 555_555);
});

test('an old-format document beside filled tables is not moved over them', async () => {
  // An older server, still running during a deploy, saved its whole document after the move.
  const { PGlite } = await import('@electric-sql/pglite');
  const zlib = await import('node:zlib');
  const { PostgresStore, readWholeState } = await import('../server/store.js');
  const store = new PostgresStore(DATABASE_URL);
  const state = await readWholeState(store);
  await store.close();
  let pg = new PGlite(dataDir);
  const before = (await pg.query('SELECT gz FROM onecharge_doc WHERE id = 1')).rows[0].gz;
  await pg.query('UPDATE onecharge_doc SET gz = $1 WHERE id = 1', [zlib.gzipSync(JSON.stringify(state))]);
  await pg.close();

  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, DEMO_SIMULATION: 'false', PORT: String(5900 + Math.floor(Math.random() * 90)), DATABASE_URL, DATA_DIR: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => (log += d));
  child.stderr.on('data', d => (log += d));
  const code = await new Promise(r => child.once('exit', r));
  assert.notEqual(code, 0, 'the server started over a second move');
  assert.match(log, /Nothing done/);

  pg = new PGlite(dataDir);
  const rows = (await pg.query('SELECT count(*)::int AS n FROM onecharge_accounts')).rows[0].n;
  await pg.query('UPDATE onecharge_doc SET gz = $1 WHERE id = 1', [before]);
  await pg.close();
  assert.ok(rows > 0, 'the rows were touched');
});
