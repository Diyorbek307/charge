import { db } from './db.js';
import { normalizePhone } from './sms.js';

/**
 * Test networks: a partner connected only to try the link — the UZGRID
 * sandbox, an OCPI demo server. Their stations are not real, so drivers do not
 * see them and cannot start a charge there. The admin sees them, and so do the
 * testers: the phones or emails in TEST_LOGINS, comma separated, like INVITE_LOGINS.
 *
 * A network is a test one when its operator says so (`test: true`); with no
 * word from the admin, the UZGRID network counts as one while Voli talks to the
 * UZGRID sandbox, and an OCPI partner whose name says demo, test or sandbox.
 * UZGRID production starts as `test: true` and is opened by the admin (server/uzgrid.js).
 */

// The same default as server/uzgrid.js: until UZGRID_API_URL names production, it is the sandbox.
const uzgridSandbox = () => /sandbox/i.test(String(process.env.UZGRID_API_URL ?? 'https://api-sandbox.uzgrid.uz/api/v1'));
const TEST_NAME = /\b(demo|test|sandbox)\b/i;

export function testNetwork(op) {
  if (!op) return false;
  if (typeof op.test === 'boolean') return op.test;
  if (op.uzgrid) return uzgridSandbox();
  if (op.ocpiPartnerId) return TEST_NAME.test(String(op.name ?? ''));
  return false;
}

export const testStation = st => testNetwork(db.byId('operators', st?.operatorId));

const key = value => {
  const s = String(value ?? '').trim();
  return normalizePhone(s) ?? s.toLowerCase();
};

const testers = () => new Set(String(process.env.TEST_LOGINS ?? '').split(',').map(key).filter(Boolean));
export const testerCount = () => testers().size;

/** The admin and the testers see test networks; nobody else. */
export function seesTestNetworks(account) {
  if (!account) return false;
  if (account.portal === 'admin') return true;
  const list = testers();
  return [account.login, account.phone, account.email].some(v => v && list.has(key(v)));
}
