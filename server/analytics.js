import { DEFAULT_COMMISSION } from './commission.js';
import { db } from './db.js';
import { orgOf } from './org.js';
import { driverCode } from './networkView.js';
import { OPERATORS as DEMO_NETWORKS } from './history.js';

/**
 * Aggregates for the dashboards, computed from sessions on every request so
 * the numbers always match the tables next to them.
 *
 * Scope follows the viewer: the admin sees the network, an operator its own
 * stations, a fleet its corporate sessions, a driver their own charges.
 */

const TZ = 5 * 3600_000; // Asia/Tashkent, no DST
const DAY = 86400_000;
const round = (n, p = 1) => Math.round(n * 10 ** p) / 10 ** p;

const tkDate = ms => new Date(ms + TZ).toISOString().slice(0, 10);
const tkHour = ms => new Date(ms + TZ).getUTCHours();
const tkWeekday = ms => (new Date(ms + TZ).getUTCDay() + 6) % 7; // Mon = 0
const tkMidnight = ms => Math.floor((ms + TZ) / DAY) * DAY - TZ;
const monthKey = ms => tkDate(ms).slice(0, 7);

/** Start of the current month in Tashkent. */
export const monthStart = (now = Date.now()) => {
  const d = new Date(now + TZ);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - TZ;
};

/**
 * Facts about a session's start that the dashboards group by. A session's start never
 * changes, so they are worked out once per session instead of on every request:
 * with a year of history, parsing dates again in every loop is what made the
 * dashboards take seconds.
 */
const startMeta = new WeakMap();
export function metaOf(s) {
  let m = startMeta.get(s);
  if (!m || m.start !== s.start) {
    const t = Date.parse(s.start);
    const day = tkDate(t);
    m = { start: s.start, t, day, month: day.slice(0, 7), hour: tkHour(t), weekday: tkWeekday(t) };
    startMeta.set(s, m);
  }
  return m;
}
/** A session's start in ms, parsed once. */
export const startOf = s => metaOf(s).t;
const minutesOf = s => {
  const m = metaOf(s);
  // The end is set once, when the charge finishes.
  if (m.end !== s.end) {
    m.end = s.end;
    m.endT = Date.parse(s.end);
  }
  return (m.endT - m.t) / 60000;
};

// The company a driver charges to now: a person who moved company starts the month afresh there.
const employerOrg = driverId => {
  const e = db.data.employees.find(x => x.driverId === driverId);
  return e ? orgOf(e) : null;
};

/** What a fleet employee has charged to their company this month — limits are checked against it. */
export function monthSpend(driverId, now = Date.now()) {
  const from = monthStart(now);
  const org = employerOrg(driverId);
  let sum = 0;
  for (const s of db.data.sessions) {
    if (s.userId === driverId && s.corporate && (!org || orgOf(s) === org) && s.status === 'completed' && startOf(s) >= from) sum += s.cost;
  }
  return sum;
}

/** monthSpend for everyone at once, in one pass: driverId → this month's spend to their company. */
export function monthSpendAll(now = Date.now()) {
  const from = monthStart(now);
  const orgs = new Map(db.data.employees.filter(e => e.driverId).map(e => [e.driverId, orgOf(e)]));
  const out = new Map();
  for (const s of db.data.sessions) {
    if (!s.corporate || s.status !== 'completed' || startOf(s) < from) continue;
    const org = orgs.get(s.userId);
    if (org && orgOf(s) !== org) continue;
    out.set(s.userId, (out.get(s.userId) ?? 0) + s.cost);
  }
  return out;
}

/** Splits a list into a Map by one field. */
const groupBy = (list, key) => {
  const m = new Map();
  for (const x of list) {
    const k = x[key];
    const a = m.get(k);
    if (a) a.push(x);
    else m.set(k, [x]);
  }
  return m;
};

function scopeSessions(viewer) {
  const all = db.data.sessions;
  switch (viewer?.portal) {
    case 'admin':
      return all;
    case 'operator':
      return all.filter(s => s.operatorId === viewer.orgId);
    case 'business':
      return all.filter(s => s.corporate && orgOf(s) === viewer.orgId);
    case 'driver':
      return all.filter(s => s.userId === viewer.id);
    default:
      return [];
  }
}

function scopeStations(viewer) {
  const all = db.data.stations;
  return viewer?.portal === 'operator' ? all.filter(s => s.operatorId === viewer.orgId) : all;
}

function totalsOf(list, stations, periodDays) {
  const done = list.filter(s => s.status === 'completed');
  const energy = done.reduce((n, s) => n + s.energy, 0);
  const revenue = done.reduce((n, s) => n + s.cost, 0);
  const minutes = done.reduce((n, s) => n + minutesOf(s), 0);
  const users = new Map();
  for (const s of done) users.set(s.userId, (users.get(s.userId) ?? 0) + 1);
  const repeat = [...users.values()].filter(n => n > 1).length;
  const commission = done.reduce((n, s) => n + s.cost * (rateFor(s) / 100), 0);
  // Share of connector-hours spent charging over the period.
  const evse = stations.reduce((n, st) => n + st.connectors.length, 0);
  const utilization = evse ? (minutes / 60) / (evse * 24 * periodDays) : 0;
  return {
    sessions: list.length,
    completed: done.length,
    failed: list.filter(s => s.status === 'failed').length,
    energy: round(energy, 1),
    revenue: Math.round(revenue),
    commission: Math.round(commission),
    payout: Math.round(revenue - commission),
    avgKwh: done.length ? round(energy / done.length, 1) : 0,
    avgCheck: done.length ? Math.round(revenue / done.length) : 0,
    avgMinutes: done.length ? Math.round(minutes / done.length) : 0,
    avgPrice: energy ? Math.round(revenue / energy) : 0,
    uniqueUsers: users.size,
    repeatShare: users.size ? round((repeat / users.size) * 100, 1) : 0,
    utilization: round(utilization * 100, 1),
    successRate: list.length ? round((done.length / list.filter(s => s.status !== 'active').length) * 100, 1) : 100,
  };
}

function rateOf(operatorId) {
  return db.byId('operators', operatorId)?.commission ?? DEFAULT_COMMISSION;
}

/** The rate locked on the session; older records fall back to the current one. */
const rateFor = s => s.commissionRate ?? rateOf(s.operatorId);

const pct = (now, before) => (before ? round(((now - before) / before) * 100, 1) : null);

export function analyticsFor(viewer, { days = 30 } = {}) {
  const now = Date.now();
  // History is 60 days, so a period and the one before it fit up to 30 days.
  const span = Math.min(Math.max(Number(days) || 30, 1), 30);
  const from = tkMidnight(now) - (span - 1) * DAY;
  const prevFrom = from - span * DAY;

  const scoped = scopeSessions(viewer);
  const stations = scopeStations(viewer);
  const inRange = [];
  const prevRange = [];
  const todayList = [];
  const midnight = tkMidnight(now);
  for (const s of scoped) {
    const t = startOf(s);
    if (t >= from) inRange.push(s);
    else if (t >= prevFrom) prevRange.push(s);
    if (t >= midnight) todayList.push(s);
  }
  const done = inRange.filter(s => s.status === 'completed');

  const totals = totalsOf(inRange, stations, span);
  const prev = totalsOf(prevRange, stations, span);
  const today = totalsOf(todayList, stations, 1);

  // One pass over the period's charges, grouped every way the dashboards need.
  const byDay = new Map();
  const byStationId = new Map();
  const failedAt = new Map();
  const byOperatorDay = new Map();
  for (const s of inRange) if (s.status === 'failed') failedAt.set(s.stationId, (failedAt.get(s.stationId) ?? 0) + 1);
  for (const s of done) {
    const { day } = metaOf(s);
    const dd = byDay.get(day) ?? { sessions: 0, energy: 0, revenue: 0 };
    dd.sessions += 1;
    dd.energy += s.energy;
    dd.revenue += s.cost;
    byDay.set(day, dd);
    const st = byStationId.get(s.stationId) ?? { sessions: 0, energy: 0, revenue: 0, minutes: 0 };
    st.sessions += 1;
    st.energy += s.energy;
    st.revenue += s.cost;
    st.minutes += minutesOf(s);
    byStationId.set(s.stationId, st);
    const od = byOperatorDay.get(s.operatorId) ?? new Map();
    od.set(day, (od.get(day) ?? 0) + s.cost);
    byOperatorDay.set(s.operatorId, od);
  }

  const daily = [];
  for (let t = from; t <= now; t += DAY) {
    const key = tkDate(t);
    const dd = byDay.get(key);
    daily.push({
      date: key,
      // Today is still running; charts leave it out so the line does not dive.
      partial: key === tkDate(now),
      sessions: dd?.sessions ?? 0,
      energy: round(dd?.energy ?? 0, 1),
      revenue: dd?.revenue ?? 0,
    });
  }

  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, sessions: 0, energy: 0 }));
  const weekday = Array.from({ length: 7 }, (_, day) => ({ day, sessions: 0, revenue: 0 }));
  const connectors = new Map();
  for (const s of done) {
    const { hour, weekday: wd } = metaOf(s);
    hourly[hour].sessions += 1;
    hourly[hour].energy = round(hourly[hour].energy + s.energy, 1);
    weekday[wd].sessions += 1;
    weekday[wd].revenue += s.cost;
    const c = connectors.get(s.connector) ?? { type: s.connector, sessions: 0, energy: 0 };
    c.sessions += 1;
    c.energy = round(c.energy + s.energy, 1);
    connectors.set(s.connector, c);
  }
  const connectorList = [...connectors.values()]
    .map(c => ({ ...c, share: done.length ? round((c.sessions / done.length) * 100, 1) : 0 }))
    .sort((a, b) => b.sessions - a.sessions);

  const byStation = stations
    .map(st => {
      const agg = byStationId.get(st.id) ?? { sessions: 0, energy: 0, revenue: 0, minutes: 0 };
      return {
        id: st.id,
        name: st.name,
        city: st.city,
        operator: st.operator,
        operatorId: st.operatorId,
        connectors: st.connectors.length,
        free: st.connectors.filter(c => c.status === 'available').length,
        sessions: agg.sessions,
        failed: failedAt.get(st.id) ?? 0,
        energy: round(agg.energy, 1),
        revenue: agg.revenue,
        utilization: round(((agg.minutes / 60) / (st.connectors.length * 24 * span)) * 100, 1),
        rating: st.rating,
      };
    })
    .sort((a, b) => b.revenue - a.revenue);

  const cities = new Map();
  for (const st of byStation) {
    const c = cities.get(st.city) ?? { city: st.city, stations: 0, connectors: 0, sessions: 0, revenue: 0, energy: 0 };
    c.stations += 1;
    c.connectors += st.connectors;
    c.sessions += st.sessions;
    c.revenue += st.revenue;
    c.energy = round(c.energy + st.energy, 1);
    cities.set(st.city, c);
  }

  const operatorIds = viewer?.portal === 'operator' ? [viewer.orgId] : viewer?.portal === 'admin' ? db.data.operators.map(o => o.id) : [];
  const inByOp = groupBy(inRange, 'operatorId');
  const prevByOp = groupBy(prevRange, 'operatorId');
  const stationsByOp = groupBy(db.data.stations, 'operatorId');
  const operators = operatorIds.map(id => {
    const o = db.byId('operators', id);
    const own = stationsByOp.get(id) ?? [];
    const t = totalsOf(inByOp.get(id) ?? [], own, span);
    const p = totalsOf(prevByOp.get(id) ?? [], own, span);
    return {
      id,
      name: o.name,
      logo: o.logo,
      status: o.status,
      integration: o.integration,
      settlement: o.payout?.mode ?? 'platform',
      since: o.since,
      region: o.region,
      contact: o.contact,
      iban: o.iban,
      commissionRate: o.commission,
      stations: own.length,
      evse: own.reduce((n, st) => n + st.connectors.length, 0),
      online: own.reduce((n, st) => n + st.connectors.filter(c => c.status !== 'unavailable').length, 0),
      ...t,
      revenueDelta: pct(t.revenue, p.revenue),
      trend: daily.map(d => byOperatorDay.get(id)?.get(d.date) ?? 0),
    };
  });

  // Six months: roll-ups for older months, live sessions for recent ones.
  const monthly = new Map();
  // Roll-ups are per operator, so only network views can use them.
  const ownMonthly =
    viewer?.portal === 'admin' || viewer?.portal === 'operator'
      ? (db.data.monthly ?? []).filter(m => operatorIds.includes(m.operatorId))
      : [];
  {
    for (const m of ownMonthly) {
      const row = monthly.get(m.month) ?? { month: m.month, sessions: 0, energy: 0, revenue: 0, commission: 0 };
      row.sessions += m.sessions;
      row.energy += m.energy;
      row.revenue += m.revenue;
      row.commission += Math.round(m.revenue * ((m.commissionRate ?? rateOf(m.operatorId)) / 100));
      monthly.set(m.month, row);
    }
  }
  const rolledUp = new Set(ownMonthly.map(m => m.month));
  for (const s of scoped) {
    if (s.status !== 'completed') continue;
    const key = metaOf(s).month;
    if (rolledUp.has(key)) continue;
    const row = monthly.get(key) ?? { month: key, sessions: 0, energy: 0, revenue: 0, commission: 0 };
    row.sessions += 1;
    row.energy = round(row.energy + s.energy, 1);
    row.revenue += s.cost;
    row.commission += Math.round(s.cost * (rateFor(s) / 100));
    monthly.set(key, row);
  }
  // Without roll-ups, the month the demo history starts in is only partly
  // covered; showing it would read as a real, very quiet month.
  if (!ownMonthly.length && scoped.length) {
    const first = scoped.reduce((m, s) => Math.min(m, startOf(s)), Infinity);
    const generated = Date.parse(db.data.historyStart ?? '');
    if (first < generated + 2 * DAY && first > monthStart(first) + DAY) monthly.delete(monthKey(first));
  }
  const months = [...monthly.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-6);

  const result = {
    range: { from: new Date(from).toISOString(), to: new Date(now).toISOString(), days: span },
    totals,
    prev,
    today,
    deltas: {
      sessions: pct(totals.sessions, prev.sessions),
      energy: pct(totals.energy, prev.energy),
      revenue: pct(totals.revenue, prev.revenue),
      avgCheck: pct(totals.avgCheck, prev.avgCheck),
      uniqueUsers: pct(totals.uniqueUsers, prev.uniqueUsers),
      avgMinutes: pct(totals.avgMinutes, prev.avgMinutes),
    },
    network: {
      stations: stations.length,
      connectors: stations.reduce((n, st) => n + st.connectors.length, 0),
      online: stations.reduce((n, st) => n + st.connectors.filter(c => c.status !== 'unavailable').length, 0),
      busy: stations.reduce((n, st) => n + st.connectors.filter(c => c.status === 'occupied').length, 0),
      cities: cities.size,
      active: scoped.filter(s => s.status === 'active').length,
    },
    daily,
    hourly,
    weekday,
    connectors: connectorList,
    stations: byStation,
    cities: [...cities.values()].sort((a, b) => b.revenue - a.revenue),
    operators,
    monthly: months,
  };

  if (viewer?.portal === 'admin' || viewer?.portal === 'operator') result.invoices = invoicesFor(operatorIds, scoped, now);

  // Money in: wallet top-ups through the payment providers.
  if (viewer?.portal === 'admin') {
    const pays = (db.data.payments ?? []).filter(p => Date.parse(p.created) >= from);
    const paid = pays.filter(p => p.status === 'paid');
    const by = provider => {
      const list = paid.filter(p => p.provider === provider);
      return { count: list.length, amount: list.reduce((n, p) => n + p.amount, 0) };
    };
    result.payments = {
      count: paid.length,
      amount: paid.reduce((n, p) => n + p.amount, 0),
      payme: by('payme'),
      click: by('click'),
      cancelled: pays.filter(p => p.status === 'cancelled' || p.status === 'expired').length,
      pending: pays.filter(p => p.status === 'pending').length,
      recent: (db.data.payments ?? []).slice(0, 40).map(p => ({
        id: p.id,
        provider: p.provider,
        userId: p.userId,
        user: (db.data.customers ?? []).find(c => c.id === p.userId)?.name ?? db.byId('accounts', p.userId)?.name ?? p.userId,
        amount: p.amount,
        status: p.status,
        created: p.created,
      })),
    };
  }

  // Customers: full contact for the admin; a network gets numbers, no name, phone or car (server/networkView.js).
  if (viewer?.portal === 'admin' || viewer?.portal === 'operator') {
    const customers = new Map((db.data.customers ?? []).map(c => [c.id, c]));
    const rows = new Map();
    for (const s of done) {
      const row = rows.get(s.userId) ?? { id: s.userId, sessions: 0, spent: 0, energy: 0, last: s.start, stations: new Set() };
      row.sessions += 1;
      row.spent += s.cost;
      row.energy = round(row.energy + s.energy, 1);
      if (s.start > row.last) row.last = s.start;
      row.stations.add(s.stationId);
      rows.set(s.userId, row);
    }
    result.customers = [...rows.values()]
      .map(r => {
        const use = { sessions: r.sessions, spent: r.spent, energy: r.energy, last: r.last, stations: r.stations.size };
        if (viewer.portal !== 'admin') return { id: r.id, name: driverCode(r.id), ...use };
        const c = customers.get(r.id) ?? db.byId('accounts', r.id);
        return { id: r.id, name: c?.name ?? r.id, phone: c?.phone ?? c?.login ?? '', car: c?.car ?? '', city: c?.city ?? '', ...use };
      })
      .sort((a, b) => b.spent - a.spent);
  }

  if (viewer?.portal === 'business' || viewer?.portal === 'admin') {
    const corporate = groupBy(done.filter(s => s.corporate), 'userId');
    const spentMonthOf = monthSpendAll(now);
    // A company sees its own people; the admin sees everyone's.
    const staff = viewer.portal === 'business' ? db.data.employees.filter(e => orgOf(e) === viewer.orgId) : db.data.employees;
    result.employees = staff.map(e => {
      const list = (e.driverId && corporate.get(e.driverId)) || [];
      return {
        id: e.id,
        name: e.name,
        dept: e.dept,
        vehicle: e.vehicle,
        phone: e.phone ?? null,
        linked: !!e.driverId,
        limit: e.limit,
        spentMonth: spentMonthOf.get(e.driverId) ?? 0,
        sessions: list.length,
        energy: round(list.reduce((n, s) => n + s.energy, 0), 1),
        spent: list.reduce((n, s) => n + s.cost, 0),
      };
    });
    const depts = new Map();
    for (const e of result.employees) {
      const d = depts.get(e.dept) ?? { dept: e.dept, spent: 0, sessions: 0 };
      d.spent += e.spent;
      d.sessions += e.sessions;
      depts.set(e.dept, d);
    }
    result.departments = [...depts.values()].sort((a, b) => b.spent - a.spent);
  }

  // A fleet sees every corporate charge of the period, with who and which car.
  if (viewer?.portal === 'business') {
    const mine = db.data.employees.filter(e => orgOf(e) === viewer.orgId);
    const employees = new Map(mine.map(e => [e.driverId, e]));
    const vehicles = new Map(db.data.vehicles.filter(v => orgOf(v) === viewer.orgId).map(v => [v.driverId, v]));
    const cityOf = new Map(db.data.stations.map(st => [st.id, st.city]));
    result.trips = inRange
      .filter(s => s.status !== 'active')
      .sort((a, b) => b.start.localeCompare(a.start))
      .map(s => {
        const e = employees.get(s.userId);
        const v = vehicles.get(s.userId);
        return {
          id: s.id,
          start: s.start,
          end: s.end,
          status: s.status,
          stationId: s.stationId,
          station: s.stationName,
          city: cityOf.get(s.stationId) ?? '',
          connector: s.connector,
          energy: s.energy,
          cost: s.cost,
          price: s.price,
          night: (s.multiplier ?? 1) < 1,
          employeeId: e?.id ?? null,
          employee: e?.name ?? s.user,
          dept: e?.dept ?? '',
          vehicle: v?.model ?? '',
          plate: v?.plate ?? '',
        };
      });
    const wallet = db.data.wallets[viewer.orgId];
    const budget = mine.reduce((n, e) => n + e.limit, 0);
    const spentOf = monthSpendAll(now);
    const spentMonth = mine.reduce((n, e) => n + (spentOf.get(e.driverId) ?? 0), 0);
    result.account = {
      balance: wallet?.balance ?? 0,
      threshold: wallet?.threshold ?? 0,
      autoTopUp: !!wallet?.autoTopUp,
      budget,
      spentMonth,
      // At the current pace, how many days the balance lasts.
      runwayDays: totals.revenue ? Math.floor((wallet?.balance ?? 0) / (totals.revenue / span)) : null,
    };
  }

  return result;
}

const DEMO_MODE = process.env.DEMO_MODE !== 'false';
/** Days after the 2nd before an unpaid month counts as overdue. */
export const PAYOUT_GRACE = 3 * DAY;
const previousMonth = now => {
  const d = new Date(now + TZ);
  const p = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return `${p.getUTCFullYear()}-${String(p.getUTCMonth() + 1).padStart(2, '0')}`;
};

/** Every active network's statements, for the payout watch. */
export function allInvoices(now = Date.now()) {
  return invoicesFor(db.data.operators.filter(o => o.status === 'active').map(o => o.id), db.data.sessions, now);
}

/**
 * Monthly statements per operator for the last four months. A month is paid
 * out on the 2nd of the next month (D+2 after close); the current month is
 * still accruing.
 */
function invoicesFor(operatorIds, sessions, now) {
  const months = [];
  const d = new Date(now + TZ);
  for (let m = 3; m >= 0; m--) {
    const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - m, 1));
    months.push(`${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const current = monthKey(now);
  const rollups = db.data.monthly ?? [];
  // Live totals per operator and month, in one pass over the sessions.
  const wanted = new Set(months);
  const ids = new Set(operatorIds);
  const live = new Map();
  for (const s of sessions) {
    if (s.status !== 'completed' || !ids.has(s.operatorId)) continue;
    const { month } = metaOf(s);
    if (!wanted.has(month)) continue;
    const k = `${s.operatorId}|${month}`;
    const a = live.get(k) ?? { sessions: 0, revenue: 0, energy: 0, commission: 0 };
    a.sessions += 1;
    a.revenue += s.cost;
    a.energy += s.energy;
    a.commission += s.cost * (rateFor(s) / 100);
    live.set(k, a);
  }
  const out = [];
  for (const month of months) {
    for (const id of operatorIds) {
      const o = db.byId('operators', id);
      if (!o || o.status !== 'active') continue;
      // A network Voli buys volume from is paid for the volume (server/volume.js), not a share of the takings.
      if (o.volume?.start && month >= o.volume.start.slice(0, 7)) continue;
      const roll = rollups.find(r => r.month === month && r.operatorId === id);
      let sessionsN = 0;
      let revenue = 0;
      let energy = 0;
      let commission = 0;
      if (roll) {
        sessionsN = roll.sessions;
        revenue = roll.revenue;
        energy = roll.energy;
        commission = Math.round(revenue * ((roll.commissionRate ?? o.commission) / 100));
      } else {
        const a = live.get(`${id}|${month}`);
        if (a) ({ sessions: sessionsN, revenue, energy, commission } = a);
        commission = Math.round(commission);
      }
      if (!sessionsN) continue;
      const [y, mm] = month.split('-').map(Number);
      const payDate = Date.UTC(y, mm, 2, 6) - TZ; // 2nd of next month, 11:00 Tashkent
      const invoiceId = `INV-${o.name.replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase()}-${month.slice(2).replace('-', '')}`;
      // Paid only once the admin marked the bank transfer (server/payouts.js). The demo's
      // history before last month counts as paid, so the prototype does not look in arrears.
      const record = (db.data.payouts ?? []).find(r => r.invoiceId === invoiceId && r.operatorId === id);
      const demoHistory = DEMO_MODE && month < previousMonth(now);
      // The demo's own networks (made-up charges): Voli owes them nothing, so they are never "overdue".
      const demoNet = DEMO_NETWORKS.some(n => n.id === id);
      const status = month === current ? 'accruing'
        : record || demoHistory ? 'paid'
        // The demo never shows Voli as late to a network: showing a partner the cabinet, that would read as arrears.
        : !DEMO_MODE && !demoNet && now >= payDate + PAYOUT_GRACE ? 'overdue'
        : 'processing';
      out.push({
        id: invoiceId,
        operatorId: id,
        operator: o.name,
        logo: o.logo,
        month,
        sessions: sessionsN,
        energy: Math.round(energy),
        revenue,
        commissionRate: revenue ? Math.round((commission / revenue) * 1000) / 10 : o.commission,
        commission,
        payout: revenue - commission,
        status,
        payDate: new Date(payDate).toISOString(),
        iban: o.iban,
        mode: o.payout?.mode ?? 'platform',
        ...(record ? { paidAt: record.paidAt, paidRef: record.ref, paidAmount: record.amount } : {}),
      });
    }
  }
  return out.reverse();
}

/** Every driver for the admin: seeded customers plus drivers who signed up through SMS. */
function directory() {
  const customers = db.data.customers ?? [];
  const known = new Set(customers.map(c => c.id));
  const list = [...customers];
  for (const a of db.rowsOf('accounts', 'portal', 'driver')) {
    if (!known.has(a.id)) list.push({ id: a.id, name: a.name, phone: a.login, car: '', city: '', registered: a.created ?? null, status: a.blocked ? 'blocked' : 'active', selfRegistered: true });
  }
  return list;
}

/** Each driver's completed charges, spend and last charge, in one pass over the charges. */
function chargeStats() {
  const stats = new Map();
  for (const s of db.rowsOf('sessions', 'status', 'completed')) {
    const row = stats.get(s.userId) ?? { sessions: 0, spent: 0, last: null };
    row.sessions += 1;
    row.spent += s.cost;
    if (!row.last || s.start > row.last) row.last = s.start;
    stats.set(s.userId, row);
  }
  return stats;
}

/** A driver matches the admin's search: name, car, city, or three digits of the phone. */
const matches = (u, raw) => {
  const q = String(raw ?? '').trim().toLowerCase();
  if (!q) return true;
  const digits = q.replace(/\D/g, '');
  return String(u.name ?? '').toLowerCase().includes(q) || String(u.car ?? '').toLowerCase().includes(q) || String(u.city ?? '').toLowerCase().includes(q) || (digits.length >= 3 && String(u.phone ?? '').includes(digits));
};

/**
 * The admin's user directory with activity. With `per`, only one page of it,
 * searched and filtered here: a million drivers must not travel to the browser.
 * Without, all of them (reports built on it on the server).
 */
export function adminUsers({ q = '', filter = 'all', page = 1, per = 0 } = {}) {
  const list = directory();
  const stats = chargeStats();
  const weekAgo = Date.now() - 7 * DAY;
  const totals = {
    total: list.length,
    active: list.filter(u => u.status === 'active' && stats.has(u.id)).length,
    newWeek: list.filter(u => u.registered && Date.parse(u.registered) >= weekAgo).length,
    blocked: list.filter(u => u.status === 'blocked').length,
  };
  const none = { sessions: 0, spent: 0, last: null };
  let users = list.filter(u => {
    const charged = stats.has(u.id);
    if (filter === 'active' && !(u.status === 'active' && charged)) return false;
    if (filter === 'idle' && (u.status !== 'active' || charged)) return false;
    if (filter === 'blocked' && u.status !== 'blocked') return false;
    return matches(u, q);
  });
  const count = users.length;
  users.sort((a, b) => (stats.get(b.id)?.last ?? '').localeCompare(stats.get(a.id)?.last ?? ''));
  if (per > 0) {
    const pages = Math.max(1, Math.ceil(count / per));
    page = Math.min(Math.max(1, Math.trunc(page) || 1), pages);
    users = users.slice((page - 1) * per, page * per);
  }
  return { ...totals, count, page, per, users: users.map(u => ({ ...u, ...(stats.get(u.id) ?? none) })) };
}

/** The first drivers that pass `test`, for the admin's search box: no charge history needed. */
export function findUsers(test, limit) {
  const out = [];
  for (const u of directory()) {
    if (out.length >= limit) break;
    if (test(u)) out.push(u);
  }
  return out;
}

export function setUserStatus(id, status) {
  if (status === 'blocked') db.dropTokens(id);
  const customer = (db.data.customers ?? []).find(c => c.id === id);
  if (customer) {
    customer.status = status;
    db.save();
    return customer;
  }
  const found = db.byId('accounts', id);
  const account = found?.portal === 'driver' ? found : null;
  if (!account) return null;
  account.blocked = status === 'blocked';
  db.save();
  return { id, status };
}

/** A blocked driver is signed out everywhere and cannot sign in again. */
export function isBlocked(accountId) {
  if (db.byId('accounts', accountId)?.blocked) return true;
  return (db.data.customers ?? []).some(c => c.id === accountId && c.status === 'blocked');
}

/** Monday 00:00 in Tashkent of the week holding `ms`. */
const tkWeek = ms => {
  const midnight = tkMidnight(ms);
  const weekday = (new Date(midnight + TZ).getUTCDay() + 6) % 7;
  return midnight - weekday * DAY;
};

/**
 * How the driver base grows and holds: the way from sign-up to a second
 * charge, drivers active in the last day, week and month, and weekly
 * cohorts by the week of their first charge — the share who charged again
 * in each week after.
 */
export function growthFor({ weeks = 8 } = {}) {
  const now = Date.now();
  const users = adminUsers().users;
  const hasCar = u => !!(u.car || db.byId('accounts', u.id)?.car);

  const funnel = [
    { step: 'Зарегистрировались', count: users.length },
    { step: 'Указали автомобиль', count: users.filter(hasCar).length },
    { step: 'Первая зарядка', count: users.filter(u => u.sessions >= 1).length },
    { step: 'Вернулись снова', count: users.filter(u => u.sessions >= 2).length },
  ].map((row, i, all) => ({ ...row, ofFirst: all[0].count ? round((row.count / all[0].count) * 100) : 0, ofPrev: i && all[i - 1].count ? round((row.count / all[i - 1].count) * 100) : 100 }));

  const done = db.data.sessions.filter(s => s.status === 'completed');
  const activeSince = ms => new Set(done.filter(s => Date.parse(s.start) >= now - ms).map(s => s.userId)).size;
  const dau = activeSince(DAY);
  const wau = activeSince(7 * DAY);
  const mau = activeSince(30 * DAY);

  // Each driver's charging weeks; the first one puts them in a cohort.
  const weeksOf = new Map();
  for (const s of done) {
    const set = weeksOf.get(s.userId) ?? new Set();
    set.add(tkWeek(Date.parse(s.start)));
    weeksOf.set(s.userId, set);
  }
  const thisWeek = tkWeek(now);
  const cohorts = [];
  for (let k = weeks - 1; k >= 0; k--) {
    const start = thisWeek - k * 7 * DAY;
    const members = [...weeksOf].filter(([, set]) => Math.min(...set) === start);
    const later = [];
    for (let w = 1; w <= k; w++) {
      const week = start + w * 7 * DAY;
      const back = members.filter(([, set]) => set.has(week)).length;
      later.push(members.length ? round((back / members.length) * 100) : 0);
    }
    cohorts.push({ week: tkDate(start), size: members.length, retention: later });
  }

  return { funnel, active: { dau, wau, mau, stickiness: mau ? round((dau / mau) * 100) : 0 }, cohorts };
}

/**
 * The figures an investor asks for, month by month: turnover through Voli,
 * our commission, charges, energy, drivers who charged, the average charge,
 * and the growth of each on the month before. Months before the detailed
 * history come from the monthly rollups, which carry no driver counts.
 */
export function investorFor() {
  const now = Date.now();
  const byMonth = new Map();
  const row = month => byMonth.get(month) ?? byMonth.set(month, { month, revenue: 0, commission: 0, sessions: 0, energy: 0, drivers: new Set(), detailed: false }).get(month);

  for (const r of db.data.monthly ?? []) {
    const m = row(r.month);
    m.revenue += r.revenue;
    m.commission += Math.round(r.revenue * ((r.commissionRate ?? rateOf(r.operatorId)) / 100));
    m.sessions += r.sessions;
    m.energy += r.energy;
  }
  // Only a month wholly inside the detailed history replaces its rollup; one it starts in the middle of keeps it.
  const historyFrom = Date.parse(db.data.historyStart ?? 0);
  const fullMonth = month => byMonth.has(month) ? Date.parse(`${month}-01T00:00:00+05:00`) >= historyFrom : true;
  for (const s of db.data.sessions) {
    if (s.status !== 'completed') continue;
    const month = monthKey(Date.parse(s.start));
    if (!fullMonth(month)) continue;
    const m = row(month);
    // A month in the detailed history is counted from the charges themselves.
    if (!m.detailed) Object.assign(m, { revenue: 0, commission: 0, sessions: 0, energy: 0, detailed: true });
    m.revenue += s.cost;
    m.commission += s.cost * (rateFor(s) / 100);
    m.sessions += 1;
    m.energy += s.energy;
    m.drivers.add(s.userId);
  }

  const current = monthKey(now);
  const months = [...byMonth.values()]
    .sort((a, b) => a.month.localeCompare(b.month))
    .map(m => ({
      month: m.month,
      partial: m.month === current,
      revenue: Math.round(m.revenue),
      commission: Math.round(m.commission),
      sessions: m.sessions,
      energy: Math.round(m.energy),
      drivers: m.detailed ? m.drivers.size : null,
      avgCheck: m.sessions ? Math.round(m.revenue / m.sessions) : 0,
    }));
  const closed = months.filter(m => !m.partial);
  const last = closed.at(-1);
  const prev = closed.at(-2);
  const first = closed[0];
  const growth = key => (last && prev && prev[key] ? round(((last[key] - prev[key]) / prev[key]) * 100, 1) : null);
  // Compound monthly growth of turnover over the whole history.
  const span = closed.length - 1;
  const cmgr = span > 0 && first.revenue ? round((Math.pow(last.revenue / first.revenue, 1 / span) - 1) * 100, 1) : null;
  const yearRunRate = last ? last.commission * 12 : 0;
  return {
    months,
    last: last ?? null,
    growth: { revenue: growth('revenue'), commission: growth('commission'), sessions: growth('sessions'), drivers: growth('drivers') },
    cmgr,
    yearRunRate,
    network: { stations: db.data.stations.length, networks: db.data.operators.filter(o => o.status === 'active').length, cities: new Set(db.data.stations.map(s => s.city)).size },
  };
}
