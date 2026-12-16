/**
 * What the app keeps between openings: built files (their names carry a hash)
 * for good, pictures for a day, pages and the service worker never. A file of
 * a replaced build is a 404, so the app reloads instead of reading a page as code.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 9900 + Math.floor(Math.random() * 90);
const ROOT = `http://127.0.0.1:${PORT}`;
const ASSETS = new URL('../dist/assets/', import.meta.url);
const skip = existsSync(ASSETS) ? false : 'the app is not built';
let server;
let dataDir;

before(async () => {
  if (skip) return;
  dataDir = mkdtempSync(join(tmpdir(), 'voli-static-'));
  server = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DATABASE_URL: '', DEMO_SIMULATION: 'false' }, stdio: 'ignore' });
  for (let i = 0; i < 300; i++) {
    try {
      if ((await fetch(`${ROOT}/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not start');
});
after(() => {
  server?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const cache = async path => (await fetch(`${ROOT}${path}`)).headers.get('cache-control') ?? '';

test('a built file is kept for good', { skip }, async () => {
  const name = readdirSync(ASSETS).find(f => f.endsWith('.js'));
  assert.match(await cache(`/assets/${name}`), /max-age=31536000.*immutable/);
});

test('a file of a replaced build is a 404 nobody keeps, not the page', { skip }, async () => {
  const res = await fetch(`${ROOT}/assets/Gone-12345678.js`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await res.text(), /<html/i);
});

test('pictures are kept for a day; pages and the service worker are asked for every time', { skip }, async () => {
  assert.match(await cache('/icon-192.png'), /max-age=86400/);
  for (const path of ['/', '/map', '/sw.js', '/manifest.json', '/asset-list.json']) assert.doesNotMatch(await cache(path), /max-age=[1-9]/, path);
});
