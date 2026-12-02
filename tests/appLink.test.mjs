/**
 * voli.uz/app — the link on flyers and QR codes: the App Store on an iPhone,
 * Google Play on Android, the page with both buttons on a computer.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 12100 + Math.floor(Math.random() * 300);
const ROOT = `http://127.0.0.1:${PORT}`;
let server;
let dataDir;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'oc-applink-'));
  server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, DEMO_SIMULATION: 'false', DATABASE_URL: '', SMTP_HOST: '', RESEND_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 450; i++) {
    try {
      if ((await fetch(`${ROOT}/api/state`)).ok) return;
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

const go = async (path, ua) => {
  const res = await fetch(`${ROOT}${path}`, { redirect: 'manual', headers: { 'User-Agent': ua } });
  return { status: res.status, to: res.headers.get('location') };
};
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; SM-A546B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

test('an iPhone goes to the App Store, Android to Google Play, a computer to the page with both', async () => {
  assert.deepEqual(await go('/app', IPHONE), { status: 302, to: 'https://apps.apple.com/uz/app/voli/id6836232117' });
  assert.deepEqual(await go('/app', ANDROID), { status: 302, to: 'https://play.google.com/store/apps/details?id=uz.voli.app' });
  assert.deepEqual(await go('/app', PC), { status: 302, to: 'https://voli.uz/join' });
});

test('the flyer mark travels to the stores, cleaned of anything but a name', async () => {
  assert.equal((await go('/app?src=flyer', IPHONE)).to, 'https://apps.apple.com/uz/app/voli/id6836232117?ct=flyer');
  assert.equal((await go('/app?src=flyer', ANDROID)).to, 'https://play.google.com/store/apps/details?id=uz.voli.app&referrer=utm_source%3Dflyer%26utm_medium%3Dqr');
  assert.equal((await go('/app?src=<x>"&a=b', IPHONE)).to, 'https://apps.apple.com/uz/app/voli/id6836232117?ct=x');
});
