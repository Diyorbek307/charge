import crypto from 'node:crypto';

/**
 * What a partner network may know about a driver: a number, and nothing else.
 * That is the contract with the networks (1.9, 15.2) and the privacy policy.
 *
 * Every record that leaves for a network goes through here: its cabinet
 * (state, live events, reports) gets the number in place of the name, and
 * records are copied field by field, so a new private field on a session or
 * a booking does not reach the network by accident.
 */

/** The driver's number: the same for one driver everywhere, and it says nothing about the person. */
export const driverCode = userId => `Водитель №${crypto.createHash('sha256').update(`driver:${userId}`).digest('hex').slice(0, 6).toUpperCase()}`;

const pick = (record, fields) => Object.fromEntries(fields.filter(f => record[f] !== undefined).map(f => [f, record[f]]));

const SESSION = [
  'id', 'userId', 'stationId', 'stationName', 'operator', 'operatorId', 'connectorId', 'connector', 'power',
  'start', 'end', 'energy', 'cost', 'basePrice', 'multiplier', 'networkPrice', 'price', 'promo', 'commissionRate',
  'status', 'stopReason', 'corporate', 'direct', 'source', 'ocppTransactionId', 'networkRef', 'rating', 'idle',
];
const TRANSACTION = ['id', 'sessionId', 'userId', 'amount', 'status', 'time'];
const BOOKING = ['id', 'userId', 'stationId', 'stationName', 'operatorId', 'connectorId', 'connectorType', 'power', 'startsAt', 'endsAt', 'graceUntil', 'minutes', 'status', 'created'];
const QUEUE = ['id', 'userId', 'stationId', 'joined', 'notified', 'notifiedAt', 'connectorId'];

const withCode = (record, fields) => ({ ...pick(record, fields), user: driverCode(record.userId) });

export const sessionForNetwork = s => withCode(s, SESSION);
export const transactionForNetwork = t => withCode(t, TRANSACTION);
export const bookingForNetwork = b => withCode(b, BOOKING);
export const queueForNetwork = q => withCode(q, QUEUE);

/** A report about a station keeps what the driver wrote, not who wrote it. */
export function alertForNetwork({ reporter, reporterId, ...alert }) {
  return reporterId ? { ...alert, reporter: driverCode(reporterId) } : alert;
}

/**
 * An event on the network's own station. Drivers and company managers act under
 * the number; the network's people and Voli's keep their names.
 * `nameOf` finds the current name of an account: texts about the queue carry it.
 */
export function eventForNetwork({ scope, ...event }, nameOf) {
  const userId = scope?.userId ?? event.payload?.userId ?? null;
  const person = ['driver', 'business'].includes(event.portal);
  const code = userId ? driverCode(userId) : 'Водитель';
  const names = [person ? event.actor : null, userId ? nameOf(userId) : null].filter(Boolean);
  const message = event.type.startsWith('queue.') ? names.reduce((text, name) => text.split(name).join(code), event.message) : event.message;
  return { ...event, actor: person ? code : event.actor, message };
}
