/**
 * Money under load, small enough for every test run: a few hundred drivers at
 * once top up (Payme repeating its calls), start with a double tap, stop twice
 * at the same moment, book and cancel. scripts/stress-money.mjs then checks
 * every wallet against its records and against what each app was told.
 * The same script runs big by hand: STRESS_DRIVERS=20000 node scripts/stress-money.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

test('under load every sum matches: billed once, nothing lost, nothing taken twice', { timeout: 240_000 }, async () => {
  const run = spawn(process.execPath, ['scripts/stress-money.mjs'], {
    env: { ...process.env, STRESS_DRIVERS: '250', STRESS_ROUNDS: '5', STRESS_PARALLEL: '120' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  run.stdout.on('data', d => (out += d));
  run.stderr.on('data', d => (err += d));
  const code = await new Promise(res => run.on('exit', res));
  const start = out.indexOf('{\n');
  assert.ok(start >= 0, `no report: ${out.slice(-500)} ${err.slice(-1500)}`);
  const report = JSON.parse(out.slice(start));
  assert.deepEqual(report.failures, [], JSON.stringify(report.failures, null, 2));
  assert.equal(code, 0);
  assert.ok(report.charges > 50, `only ${report.charges} charges ran`);
  assert.equal(report.billed, report.charges, 'every charge billed once');
  assert.ok(report.topups > 100, `only ${report.topups} top-ups went through`);
});
