/**
 * Reminders to drivers about money, before it becomes a problem:
 *
 *   - a pay-later debt falls due tomorrow (server/credit.js): once per debt,
 *     the day before, with what is owed;
 *   - a charge left little on the driver's balance at a network paid directly
 *     (server/direct.js): once, when the balance drops below NETWORK_LOW, so the
 *     next charge there does not stop for want of money.
 *
 * Each goes out as an event for the driver: the in-app notifications, push and
 * Telegram (server/push.js) carry it.
 */
import { db } from './db.js';
import { emit, onEvent } from './api.js';
import { debtsDueSoon } from './credit.js';
import { netBalance } from './direct.js';

const DAY = 86_400_000;
/** Below this the balance at a network will not pay for an ordinary charge (about 15 kWh). */
export const NETWORK_LOW = 30_000;
const sum = n => `${Math.round(n).toLocaleString('ru-RU')} сум`;

/** Debts due in the next day get one reminder each; returns how many went out. */
export function remindDebts(now = Date.now()) {
  const due = debtsDueSoon(DAY, now);
  // One message per driver, with all they owe by tomorrow.
  const byDriver = new Map();
  for (const d of due) {
    d.dueReminded = new Date(now).toISOString();
    const left = d.amount - (d.repaid ?? 0);
    const row = byDriver.get(d.userId) ?? { amount: 0, dueAt: d.dueAt };
    row.amount += left;
    if (d.dueAt < row.dueAt) row.dueAt = d.dueAt;
    byDriver.set(d.userId, row);
  }
  for (const [userId, { amount, dueAt }] of byDriver) {
    if (amount <= 0) continue;
    const when = new Date(dueAt).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tashkent' });
    emit({
      type: 'credit.due',
      portal: 'system',
      actor: 'Voli',
      message: `Завтра срок оплаты долга за зарядку: ${sum(amount)}, до ${when}. Погасите его в кошельке — иначе зарядка в долг приостановится`,
      entity: userId,
      payload: { userId, amount, dueAt },
    });
  }
  if (due.length) db.save();
  return byDriver.size;
}

/** After a charge at a network paid directly: a notice when the balance there has just run low. */
export function remindNetworkLow(session) {
  if (!session?.direct || !(session.cost > 0)) return false;
  const after = netBalance(session.userId, session.direct);
  const before = after + session.cost;
  if (after >= NETWORK_LOW || before < NETWORK_LOW) return false;
  const network = db.byId('operators', session.direct)?.name ?? session.direct;
  emit({
    type: 'network.low',
    portal: 'system',
    actor: 'Voli',
    message: `На балансе сети ${network} осталось ${sum(after)} — пополните его, чтобы следующая зарядка там не остановилась`,
    entity: session.id,
    payload: { userId: session.userId, operatorId: session.direct, balance: after },
  });
  return true;
}

export function startReminders() {
  onEvent(event => {
    if (event.type === 'session.stop') remindNetworkLow(db.byId('sessions', event.entity));
  });
  const t = setInterval(() => {
    try {
      remindDebts();
    } catch (e) {
      console.warn('[reminders]', e.message);
    }
  }, 30 * 60_000);
  t.unref?.();
  // Also soon after a start, so a restart near the time does not skip a day.
  setTimeout(() => {
    try {
      remindDebts();
    } catch (e) {
      console.warn('[reminders]', e.message);
    }
  }, Number(process.env.REMINDER_FIRST_MS) || 60_000).unref?.();
}
