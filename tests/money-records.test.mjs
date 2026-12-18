/**
 * Money records are not cut to a fixed length: top-up orders that money
 * touched are kept however many there are, and a driver's points do not
 * change when old history lines leave the list.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'voli-records-'));
process.env.DATABASE_URL = '';
const { keptOrders, ORDER_LIST_SOFT_MAX } = await import('../server/orderKeep.js');
const { db } = await import('../server/db.js');
const { addPoints, loyaltyFor, redeemPoints } = await import('../server/driverFeatures.js');
await db.ready;

const DAY = 86_400_000;
const order = (i, extra) => ({ id: `PAY-${i}`, userId: 'u', walletId: 'u', amount: 10_000, created: new Date(Date.now() - 60 * DAY).toISOString(), payme: null, click: null, ...extra });

test('paid, pending and refunded top-ups are all kept past 3 000; only old unpaid untouched ones go', () => {
  const list = [
    ...Array.from({ length: ORDER_LIST_SOFT_MAX }, (_, i) => order(i, { status: 'paid', payme: { id: `t${i}`, state: 2 }, paidAt: new Date().toISOString() })),
    order('slow', { status: 'pending', created: new Date().toISOString() }),
    order('refunded', { status: 'cancelled', payme: { id: 'r', state: -2 } }),
    order('touched', { status: 'expired', payme: { id: 'x', state: -1 } }),
    ...Array.from({ length: 50 }, (_, i) => order(`old-${i}`, { status: 'expired' })),
    order('fresh-expired', { status: 'expired', created: new Date(Date.now() - DAY).toISOString() }),
  ];
  const kept = keptOrders(list);
  assert.equal(kept.length, list.length - 50);
  for (const id of ['PAY-0', `PAY-${ORDER_LIST_SOFT_MAX - 1}`, 'PAY-slow', 'PAY-refunded', 'PAY-touched', 'PAY-fresh-expired']) assert.ok(kept.some(o => o.id === id), id);
  // A short list is left as it is.
  const short = list.slice(-60);
  assert.equal(keptOrders(short), short);
});

test('points stay when old history leaves the list, and an exchange cannot come back', () => {
  db.data.wallets['acc-points'] = { balance: 0, currency: 'UZS', autoTopUp: false, threshold: 0, card: null };
  addPoints('acc-points', 500, 'Зарядка');
  assert.equal(redeemPoints('acc-points', 300).error, undefined);
  assert.equal(loyaltyFor('acc-points').balance, 200);
  // Other drivers fill the history until this driver's lines are gone from it.
  db.data.points = db.data.points.filter(p => p.userId !== 'acc-points');
  assert.equal(loyaltyFor('acc-points').balance, 200, 'the balance does not depend on the history list');
  assert.equal(redeemPoints('acc-points', 300).status, 409, 'spent points do not come back');
});

test('a driver keeps their own notifications when hundreds of others happen after them', async () => {
  const { emit } = await import('../server/api.js');
  const topup = (userId, amount) => emit({ type: 'wallet.topup', portal: 'system', actor: 'Payme', message: `+${amount}`, entity: userId, payload: { amount, userId, walletId: userId } });
  topup('acc-mine', 50_000);
  for (let i = 0; i < 400; i++) topup(`acc-other-${i}`, 10_000);
  assert.ok(!db.data.events.some(e => e.scope?.userId === 'acc-mine'), 'the shared feed has moved on');
  assert.equal(db.data.inbox['acc-mine']?.[0]?.payload.amount, 50_000, 'the driver still has it');
  const { deleteAccount } = await import('../server/accountDeletion.js');
  db.data.accounts.push({ id: 'acc-mine', portal: 'driver', name: 'X', login: 'x' });
  deleteAccount({ id: 'acc-mine' });
  assert.equal(db.data.inbox['acc-mine'], undefined, 'deleting the account deletes the notifications');
});

test('a booking the driver could not use gives the fee back; a no-show keeps it; a driver who came is not called a no-show', async () => {
  const { pruneBookings } = await import('../server/api.js');
  const st = db.data.stations.find(s => s.connectors?.length >= 2);
  const [c1, c2] = st.connectors;
  for (const c of st.connectors) c.status = 'available';
  const at = minutesAgo => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const book = (id, userId) => {
    db.data.wallets[userId] = { balance: 0, currency: 'UZS', autoTopUp: false, threshold: 0, card: null };
    const b = { id, code: id, userId, walletId: userId, stationId: st.id, connectorId: c1.id, status: 'active', fee: 5_000, startsAt: at(40), endsAt: at(20), graceUntil: at(5) };
    db.data.bookings.unshift(b);
    return b;
  };
  const charge = (userId, connectorId) => db.data.sessions.unshift({ id: `S-${userId}`, userId, stationId: st.id, connectorId, status: 'completed', start: at(50), end: at(10) });

  const blocked = book('BK-blocked', 'acc-bk-1');
  charge('acc-someone-else', c1.id); // their charge held the connector through the window
  const came = book('BK-came', 'acc-bk-2');
  charge('acc-bk-2', c2.id); // came, and charged on the other connector
  pruneBookings();
  assert.equal(blocked.status, 'expired');
  assert.equal(blocked.refunded, true);
  assert.equal(db.data.wallets['acc-bk-1'].balance, 5_000, 'the fee is back');
  assert.equal(came.status, 'used');
  assert.equal(db.data.wallets['acc-bk-2'].balance, 0);

  // A booking far from any other charge, the connector working: a real no-show.
  db.data.sessions = db.data.sessions.filter(s => s.stationId !== st.id);
  const noShow = book('BK-noshow', 'acc-bk-3');
  pruneBookings();
  assert.equal(noShow.status, 'expired');
  assert.equal(noShow.refunded, false);
  assert.equal(db.data.wallets['acc-bk-3'].balance, 0);

  // The connector broke during the window.
  const broken = book('BK-broken', 'acc-bk-4');
  c1.status = 'unavailable';
  pruneBookings();
  assert.equal(broken.refunded, true);
  assert.equal(db.data.wallets['acc-bk-4'].balance, 5_000);
  c1.status = 'available';
});

test('a faulty meter or network total cannot empty a wallet: it is capped and flagged', async () => {
  const { completeSession, sessionEnergyCeiling } = await import('../server/api.js');
  const st = db.data.stations[0];
  const plant = (id, extra = {}) => {
    db.data.wallets[id] = { balance: 1_000_000, currency: 'UZS', autoTopUp: false, threshold: 0, card: null };
    const s = { id: `S-${id}`, userId: id, user: 'Тест', stationId: st.id, stationName: st.name, operatorId: st.operatorId, connectorId: st.connectors[0].id, status: 'active', start: new Date(Date.now() - 30 * 60_000).toISOString(), power: 50, price: 2_000, ...extra };
    db.data.sessions.unshift(s);
    return s;
  };
  assert.equal(sessionEnergyCeiling(50, 30), 60, 'a short charge is never cut below 60 kWh');
  assert.equal(sessionEnergyCeiling(22, 600), 265, 'a long AC charge: 22 kW × 10 h, with room');
  assert.equal(sessionEnergyCeiling(350, 600), 300, 'never more than any car holds');

  const meter = plant('acc-meter');
  completeSession(meter, 'Тест', { energyKwh: 99_999 });
  assert.equal(meter.energy, 60);
  assert.equal(meter.cost, 120_000);
  assert.deepEqual(meter.capped.energy, { reported: 99_999, billed: 60 });
  assert.equal(db.data.wallets['acc-meter'].balance, 880_000);

  const network = plant('acc-network');
  completeSession(network, 'Тест', { energyKwh: 20, cost: 5_000_000 });
  assert.equal(network.cost, 360_000);
  assert.equal(network.capped.cost.reported, 5_000_000);

  const negative = plant('acc-negative');
  completeSession(negative, 'Тест', { energyKwh: 10, cost: -50_000 });
  assert.equal(negative.cost, 20_000, 'a negative total is ignored, our price applies');
  assert.equal(db.data.wallets['acc-negative'].balance, 980_000, 'nothing is added to the wallet');

  const normal = plant('acc-normal');
  completeSession(normal, 'Тест', { energyKwh: 21 });
  assert.equal(normal.cost, 42_000);
  assert.equal(normal.capped, undefined);
});
