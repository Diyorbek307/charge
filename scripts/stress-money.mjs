/**
 * Money under load. Many drivers at once top up through Payme (with the
 * provider's repeated calls), start charges (with double taps), stop them
 * twice at the same moment, book and cancel. A real server runs in this
 * process, so at the end every sum can be checked against its own records:
 *
 *   - each wallet holds exactly what came in minus what was spent;
 *   - the same sum, counted from what the driver's app was told;
 *   - every charge is billed exactly once, at the price in its record;
 *   - nobody is left charging, no plug is busy without a charge;
 *   - no balance is below zero, and the server answered no request with an error.
 *
 *   node scripts/stress-money.mjs
 *   STRESS_DRIVERS=5000 STRESS_ROUNDS=10 node scripts/stress-money.mjs
 *   STRESS_IDLE=1000000 node scripts/stress-money.mjs   also a million sleeping accounts,
 *                                                       already in the store when the server starts
 *   STRESS_STORE=pglite node scripts/stress-money.mjs   on Postgres (PGlite) instead of the file journal
 *
 * Prints a report; exits with 1 when any check fails.
 */
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import crypto from 'node:crypto';

const DRIVERS = Number(process.env.STRESS_DRIVERS) || 2000;
const ROUNDS = Number(process.env.STRESS_ROUNDS) || 8;
const IDLE = Number(process.env.STRESS_IDLE) || 0;
const PARALLEL = Number(process.env.STRESS_PARALLEL) || 200;
const SEED = Number(process.env.STRESS_SEED) || 20261218;
const STORE = process.env.STRESS_STORE === 'pglite' ? 'pglite' : 'file';
const PAYME_KEY = 'stress-payme-key';

const dataDir = mkdtempSync(join(tmpdir(), 'voli-stress-'));
const DATABASE_URL = STORE === 'pglite' ? `pglite://${join(dataDir, 'pg').replace(/\\/g, '/')}` : '';
const PORT = 20000 + Math.floor(Math.random() * 20000);
Object.assign(process.env, {
  PORT: String(PORT),
  DATA_DIR: dataDir,
  DATABASE_URL,
  PUBLIC_URL: '',
  DEMO_SIMULATION: 'false',
  PAYME_KEY,
  PAYME_MERCHANT_ID: 'stress-merchant',
});
// The server's own log lines would drown the report.
const quiet = process.env.STRESS_VERBOSE ? null : console.log;
if (quiet) console.log = () => {};
const say = (...a) => (quiet ?? console.log)(...a);

// A seeded random, so a failing run can be repeated exactly.
let r = SEED >>> 0;
const rand = () => {
  r = (r + 0x6d2b79f5) >>> 0;
  let t = r;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = xs => xs[Math.floor(rand() * xs.length)];
const sleep = ms => new Promise(res => setTimeout(res, ms));

const BASE = `http://127.0.0.1:${PORT}/api`;
const stats = new Map(); // endpoint -> { n, ms[], codes{} }
const serverErrors = [];
const refused = { n: 0, retried: 0 };
const lost = []; // requests that broke mid-way: their outcome is unknown to the "app"
async function call(name, path, { method = 'GET', token, body, headers = {} } = {}) {
  const t0 = performance.now();
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`${BASE}${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
      break;
    } catch (e) {
      // Refused: the server never saw it (its queue of new connections was full), so it is safe to send again.
      if (e?.cause?.code === 'ECONNREFUSED' && attempt < 8) {
        refused.n++;
        refused.retried++;
        await sleep(50 * 2 ** attempt);
        continue;
      }
      lost.push({ name, path, error: String(e?.cause?.code ?? e?.message ?? e) });
      throw Object.assign(new Error('lost'), { lost: true, token });
    }
  }
  const text = await res.text();
  const took = performance.now() - t0;
  const s = stats.get(name) ?? { n: 0, ms: [], codes: {} };
  s.n++;
  s.ms.push(took);
  s.codes[res.status] = (s.codes[res.status] ?? 0) + 1;
  stats.set(name, s);
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (res.status >= 500 && !(name === 'payme' && res.status === 200)) serverErrors.push({ name, path, status: res.status, data });
  return { status: res.status, data };
}
const payme = (method, params) =>
  call('payme', '/payments/payme', {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`Paycom:${PAYME_KEY}`).toString('base64')}` },
    body: { jsonrpc: '2.0', id: 1, method, params },
  }).then(x => x.data);

/** Runs jobs with at most `n` at once. */
async function pool(jobs, n) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (i < jobs.length) await jobs[i++]();
    }),
  );
}

// ---------------------------------------------------------------------------
const started = Date.now();
const consentAt = new Date().toISOString();
const idleAccount = (i, consent) => {
  const phone = `+99866${String(i).padStart(7, '0')}`;
  return {
    id: `acc-idle-${i}`, portal: 'driver', login: phone, phone, email: null, oauth: null, salt: 'x', hash: 'x', noPassword: true, otp: null,
    name: `Driver ${i}`, role: 'Водитель', org: null, orgId: null, avatar: 'DR', lastLogin: null,
    created: consentAt, twoFactor: { enabled: false, secret: null, pending: null }, consent,
  };
};

// The sleeping accounts are in the store before the server starts, as in a big
// live database: the start reads them as rows, nothing is made through the app.
let idleWriteMs = 0;
if (IDLE) {
  const t = Date.now();
  const { seed } = await import('../server/seed.js');
  const { openStore, splitDocument, rowFor } = await import('../server/store.js');
  const { doc, sources, rows } = splitDocument(seed());
  const consent = { version: 1, at: consentAt, marketing: false }; // asleep: never asked again
  function* all() {
    yield* rows();
    let rid = sources.accounts.length;
    let ord = Object.keys(sources.wallets).length;
    for (let i = 0; i < IDLE; i++) {
      const a = idleAccount(i, consent);
      yield rowFor('accounts', ++rid, null, a);
      yield rowFor('wallets', a.id, ++ord, { balance: 0, currency: 'UZS', autoTopUp: false, threshold: 0, card: null });
    }
  }
  const store = openStore(DATABASE_URL, dataDir);
  await store.replaceAll(JSON.stringify(doc), all());
  await store.close();
  idleWriteMs = Date.now() - t;
}

const bootStarted = Date.now();
await import('../server.js');
const { db } = await import('../server/db.js');
const { setting } = await import('../server/settings.js');
for (let i = 0; i < 200; i++) {
  try {
    if ((await fetch(`${BASE}/state`)).ok) break;
  } catch {
    /* not up yet */
  }
  await sleep(100);
}
await db.ready;
const bootMs = Date.now() - bootStarted;

// Drivers made straight in the database: signing up a thousand people over SMS
// would only test the SMS limits.
const consent = { version: setting('legal.consentVersion'), at: new Date().toISOString(), marketing: false };
const blank = () => ({ balance: 0, currency: 'UZS', autoTopUp: false, threshold: 0, card: null });
function makeDriver(i, prefix) {
  const id = `acc-${prefix}-${i}`;
  const phone = `+99877${String(i).padStart(7, '0')}`;
  const account = {
    id, portal: 'driver', login: phone, phone, email: null, oauth: null, salt: 'x', hash: 'x', noPassword: true, otp: null,
    name: `Driver ${i}`, role: 'Водитель', org: null, orgId: null, avatar: 'DR', lastLogin: null,
    created: new Date().toISOString(), twoFactor: { enabled: false, secret: null, pending: null }, consent,
  };
  db.data.accounts.push(account);
  db.data.wallets[id] = blank();
  return account;
}
const drivers = Array.from({ length: DRIVERS }, (_, i) => {
  const account = makeDriver(i, 'st');
  return { id: account.id, token: db.issueToken(account), seen: 0, notes: [] };
});
const admin = db.data.accounts.find(a => a.portal === 'admin');
const adminToken = admin ? db.issueToken(admin) : null;
db.save();

const state = (await call('state', '/state', { token: drivers[0].token })).data;
const plugs = state.stations.flatMap(st => st.connectors.filter(c => c.status !== 'unavailable').map(c => ({ stationId: st.id, connectorId: c.id })));
if (!plugs.length) throw new Error('no stations to charge at');

// ---------------------------------------------------------------------------
// What each driver does in a round.

async function topUp(d) {
  const amount = pick([20_000, 50_000, 100_000, 250_000]);
  const made = await call('topup', '/payments/topup', { method: 'POST', token: d.token, body: { provider: 'payme', amount } });
  if (made.status !== 200) return d.notes.push(`topup ${made.status}`);
  const account = { order_id: made.data.order.id };
  const id = crypto.randomBytes(12).toString('hex');
  await payme('CheckPerformTransaction', { amount: amount * 100, account });
  // Payme repeats calls it is unsure about: create twice, perform three times at once.
  await Promise.all([payme('CreateTransaction', { id, time: Date.now(), amount: amount * 100, account }), payme('CreateTransaction', { id, time: Date.now(), amount: amount * 100, account })]);
  const done = await Promise.all([payme('PerformTransaction', { id }), payme('PerformTransaction', { id }), payme('PerformTransaction', { id })]);
  if (done.some(x => x?.result?.state === 2)) d.seen += amount;
  // Now and then the payment is cancelled afterwards: the money goes back if unspent.
  if (rand() < 0.08) {
    const back = await Promise.all([payme('CancelTransaction', { id, reason: 5 }), payme('CancelTransaction', { id, reason: 5 })]);
    if (back.some(x => x?.result?.state === -2)) d.seen -= amount;
  }
}

async function charge(d) {
  const plug = pick(plugs);
  // A double tap on «Start».
  const tries = await Promise.all([
    call('start', '/sessions/start', { method: 'POST', token: d.token, body: plug }),
    rand() < 0.5 ? call('start', '/sessions/start', { method: 'POST', token: d.token, body: plug }) : null,
  ]);
  const ok = tries.filter(x => x?.status === 200);
  if (ok.length > 1) d.notes.push('two charges started at once');
  if (!ok.length) return;
  const session = ok[0].data.session;
  await sleep(rand() * 40);
  // «Stop» twice at once, sometimes the network's admin too.
  const stops = await Promise.all([
    call('stop', `/sessions/${session.id}/stop`, { method: 'POST', token: d.token }),
    call('stop', `/sessions/${session.id}/stop`, { method: 'POST', token: d.token }),
    adminToken && rand() < 0.2 ? call('stop', `/sessions/${session.id}/stop`, { method: 'POST', token: adminToken }) : null,
  ]);
  const billed = stops.filter(x => x?.status === 200);
  if (billed.length > 1) d.notes.push(`stopped ${billed.length} times: ${session.id}`);
  for (const b of billed) d.seen -= b.data.transaction.amount - (b.data.transaction.bonus ?? 0);
  if (!billed.length) d.notes.push(`not stopped: ${session.id} ${stops.map(x => x?.status).join('/')}`);
}

async function book(d) {
  const plug = pick(plugs);
  const startsAt = new Date(Date.now() + (10 + Math.floor(rand() * 100)) * 60_000).toISOString();
  const made = await call('book', `/stations/${plug.stationId}/bookings`, { method: 'POST', token: d.token, body: { connectorId: plug.connectorId, minutes: 30, startsAt } });
  if (made.status !== 200) return;
  d.seen -= made.data.booking.fee;
  if (rand() < 0.7) {
    const gone = await Promise.all([
      call('unbook', `/bookings/${made.data.booking.id}`, { method: 'DELETE', token: d.token }),
      call('unbook', `/bookings/${made.data.booking.id}`, { method: 'DELETE', token: d.token }),
    ]);
    const ok = gone.filter(x => x.status === 200);
    if (ok.length > 1) d.notes.push('booking cancelled twice');
    if (ok.some(x => x.data.refunded)) d.seen += made.data.booking.fee;
  }
}

const look = d => call('state', '/state', { token: d.token });

const loadStarted = Date.now();
for (let round = 0; round < ROUNDS; round++) {
  const jobs = drivers.map(d => async () => {
    const x = rand();
    try {
      if (round === 0 || x < 0.3) await topUp(d);
      else if (x < 0.75) await charge(d);
      else if (x < 0.85) await book(d);
      else await look(d);
    } catch (e) {
      if (!e.lost) throw e;
      // The app never heard back: what it was told is incomplete, the server's records still must add up.
      d.uncertain = true;
    }
  });
  await pool(jobs, PARALLEL);
}
const loadMs = Date.now() - loadStarted;

// ---------------------------------------------------------------------------
// Checks, against the server's own records.
await sleep(300);
const ids = new Set(drivers.map(d => d.id));
const failures = [];
const fail = (what, detail) => failures.length < 50 && failures.push({ what, ...detail });

const sessions = db.data.sessions.filter(s => ids.has(s.userId));
const txBySession = new Map();
for (const t of db.data.transactions) if (ids.has(t.userId)) txBySession.set(t.sessionId, [...(txBySession.get(t.sessionId) ?? []), t]);

for (const s of sessions) {
  const tx = txBySession.get(s.id) ?? [];
  if (s.status === 'active') fail('left charging', { session: s.id });
  if (s.status === 'completed' && tx.length !== 1) fail('billed not exactly once', { session: s.id, times: tx.length });
  if (tx[0] && tx[0].amount !== s.cost) fail('bill differs from the charge', { session: s.id, bill: tx[0].amount, cost: s.cost });
}
for (const [sessionId, tx] of txBySession) if (!sessions.some(s => s.id === sessionId)) fail('a bill with no charge', { sessionId, n: tx.length });

const active = db.data.sessions.filter(s => s.status === 'active');
for (const st of db.data.stations) {
  for (const c of st.connectors) {
    const on = active.filter(s => s.stationId === st.id && s.connectorId === c.id);
    if (on.length > 1) fail('two charges on one plug', { station: st.id, connector: c.id });
    if (c.status === 'occupied' && !on.length && ids.size) {
      // Only plugs our drivers used: the demo data has its own busy plugs.
      if (sessions.some(s => s.stationId === st.id && s.connectorId === c.id)) fail('plug busy with no charge', { station: st.id, connector: c.id });
    }
  }
}

for (const d of drivers) {
  const wallet = db.data.wallets[d.id];
  const orders = (db.data.payments ?? []).filter(o => o.userId === d.id);
  const paidIn = orders.filter(o => o.status === 'paid').reduce((n, o) => n + o.amount, 0);
  const spent = sessions
    .filter(s => s.userId === d.id && s.status === 'completed')
    .reduce((n, s) => n + (txBySession.get(s.id) ?? []).reduce((k, t) => k + t.amount - (t.bonus ?? 0), 0), 0);
  const fees = db.data.bookings.filter(b => b.userId === d.id).reduce((n, b) => n + (b.refunded ? 0 : b.fee), 0);
  // The cable left in after the charge: the idle fee, kept on the charge.
  const idle = sessions.filter(s => s.userId === d.id).reduce((n, s) => n + (s.idle?.fee ?? 0), 0);
  const ledger = paidIn - spent - fees - idle;
  if (wallet.balance < 0) fail('balance below zero', { driver: d.id, balance: wallet.balance });
  if (wallet.balance !== ledger) fail('wallet differs from its records', { driver: d.id, balance: wallet.balance, ledger, paidIn, spent, fees, idle, orders: orders.map(o => `${o.status}:${o.amount}:${o.payme?.state ?? '-'}`), allOrders: (db.data.payments ?? []).length });
  if (!d.uncertain && wallet.balance !== d.seen) fail('wallet differs from what the app was told', { driver: d.id, balance: wallet.balance, told: d.seen });
  for (const n of d.notes) if (!/^topup 429/.test(n)) fail('odd answer', { driver: d.id, note: n });
}
for (const [id, w] of Object.entries(db.data.wallets)) if (w.balance < 0) fail('balance below zero', { wallet: id, balance: w.balance });
for (const e of serverErrors.slice(0, 10)) fail('server error', e);

// ---------------------------------------------------------------------------
const q = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]) : 0;
};
const requests = [...stats.values()].reduce((n, s) => n + s.n, 0);
// Each save writes the rows that changed: how many, and how long the slowest took.
const flushT = Date.now();
await db.flush();
const flushMs = Date.now() - flushT;
const journal = join(dataDir, 'store.ndjson');
const mem = process.memoryUsage();
const report = {
  drivers: DRIVERS,
  rounds: ROUNDS,
  store: STORE,
  idleAccounts: IDLE,
  idleWriteMs,
  bootMs,
  requests,
  seconds: Math.round(loadMs / 100) / 10,
  perSecond: Math.round(requests / (loadMs / 1000)),
  charges: sessions.length,
  billed: [...txBySession.values()].reduce((n, t) => n + t.length, 0),
  topups: (db.data.payments ?? []).filter(o => ids.has(o.userId) && o.status === 'paid').length,
  money: drivers.reduce((n, d) => n + db.data.wallets[d.id].balance, 0),
  refusedConnections: refused.n,
  lostRequests: lost.length,
  lostSample: lost.slice(0, 5),
  driversWithLostAnswers: drivers.filter(d => d.uncertain).length,
  endpoints: Object.fromEntries([...stats].map(([k, s]) => [k, { n: s.n, p50: q(s.ms, 50), p95: q(s.ms, 95), p99: q(s.ms, 99), codes: s.codes }])),
  database: {
    rows: db.counts(),
    saves: db.stats,
    lastFlushMs: flushMs,
    documentKb: Math.round(db.stats.docBytes / 1024),
    // What fills the document (everything but the tables), the biggest first.
    documentTopKb: Object.fromEntries(
      Object.keys(db.data)
        .filter(k => !(k in db.counts()))
        .map(k => [k, Math.round((JSON.stringify(db.data[k]) ?? '').length / 1024)])
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8),
    ),
    ...(STORE === 'file' && existsSync(journal) ? { journalMb: Math.round(statSync(journal).size / 1e5) / 10 } : {}),
  },
  memoryMb: { rss: Math.round(mem.rss / 1e6), heap: Math.round(mem.heapUsed / 1e6) },
  failures,
  minutes: Math.round((Date.now() - started) / 600) / 100,
};
say(JSON.stringify(report, null, 2));
try {
  rmSync(dataDir, { recursive: true, force: true });
} catch {
  /* Windows may hold files briefly */
}
process.exit(failures.length ? 1 : 0);
