/**
 * Voli Plus renews itself once, and only soon after the month ended: a wallet
 * topped up weeks later is not charged for the months that went by.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'voli-plus-renew-'));
process.env.DATABASE_URL = '';
const { db } = await import('../server/db.js');
const { plusActive, plusFor, PLUS } = await import('../server/plus.js');
await db.ready;

const DAY = 86_400_000;
const subscriber = (id, endedDaysAgo, balance) => {
  db.data.wallets[id] = { balance, currency: 'UZS', autoTopUp: false, threshold: 0, card: null };
  const ended = Date.now() - endedDaysAgo * DAY;
  (db.data.subscriptions ??= {})[id] = {
    since: new Date(ended - 40 * DAY).toISOString(),
    periodStart: new Date(ended - 30 * DAY).toISOString(),
    renewsAt: new Date(ended).toISOString(),
    autoRenew: true,
  };
};

test('a month that just ended renews once, from now, however often Plus is checked', () => {
  subscriber('acc-plus-1', 1, PLUS.price * 10);
  for (let i = 0; i < 20; i++) assert.equal(plusActive('acc-plus-1'), true);
  assert.equal(db.data.wallets['acc-plus-1'].balance, PLUS.price * 9);
  assert.ok(Date.parse(plusFor('acc-plus-1').renewsAt) > Date.now() + (PLUS.days - 1) * DAY);
});

test('money that comes in months later is not taken for the months gone by', () => {
  subscriber('acc-plus-2', 90, 0);
  assert.equal(plusActive('acc-plus-2'), false);
  db.data.wallets['acc-plus-2'].balance = PLUS.price * 10;
  for (let i = 0; i < 20; i++) assert.equal(plusActive('acc-plus-2'), false);
  assert.equal(db.data.wallets['acc-plus-2'].balance, PLUS.price * 10);
  assert.equal(db.data.subscriptions['acc-plus-2'].autoRenew, false);
});

test('a wallet that was short on the day renews when topped up within the grace days', () => {
  subscriber('acc-plus-3', 2, 0);
  assert.equal(plusActive('acc-plus-3'), false);
  db.data.wallets['acc-plus-3'].balance = PLUS.price;
  assert.equal(plusActive('acc-plus-3'), true);
  assert.equal(db.data.wallets['acc-plus-3'].balance, 0);
});
