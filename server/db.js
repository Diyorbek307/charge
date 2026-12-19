import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { seed, SCHEMA_VERSION, freshDemoPhotos, demoRatesAt5, DEMO_ACCOUNTS } from './seed.js';
import { report } from './monitoring.js';
import { TABLES, STORE_FORMAT, PostgresStore, openStore, rowFor, splitDocument, pointSums } from './store.js';
import { ListTable, KeyedTable, WATCH_MS } from './rows.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '.data');

/**
 * Collections holding real people's data rather than demo fixtures. A demo
 * reset or a schema reseed replaces everything else but carries these over.
 */
const KEEP = ['leads'];
const carry = (from, into) => {
  for (const key of KEEP) if (Array.isArray(from?.[key])) into[key] = from[key];
  into.counters.lead = Math.max(into.counters.lead ?? 1, from?.counters?.lead ?? 1);
  return into;
};

/**
 * Moving to another database (24.11.2026: to a server in Uzbekistan, as the law
 * on personal data asks). With MIGRATE_FROM_DATABASE_URL set to the old one and
 * DATABASE_URL to the new, empty one, the server copies the state and the backups
 * across on start, then works from the new one. A new database that already holds
 * the state is left alone, so later restarts with the variable still set do nothing.
 * If the old one cannot be read, the server stops rather than start empty.
 */
async function migrateInto(target, fromUrl) {
  if (!fromUrl || !(target instanceof PostgresStore)) return null;
  if (fromUrl === target.url) throw new Error('MIGRATE_FROM_DATABASE_URL совпадает с DATABASE_URL');
  if (await target.hasState()) {
    console.log('[db] the new database already has the data; MIGRATE_FROM_DATABASE_URL can be removed');
    return null;
  }
  const source = new PostgresStore(fromUrl);
  try {
    const head = await source.loadHead();
    if (!head) throw new Error('в старой базе нет данных — перенос остановлен, чтобы не начать с пустой');
    const backups = await source.allBackups();
    for (const b of backups) await target.saveBackup(b.name, b.gz, b.meta);
    if (head.format === 'tables') await target.replaceAll(JSON.stringify(head.doc), source.rows());
    else {
      const { doc, rows } = splitDocument(head.doc);
      await target.replaceAll(JSON.stringify(doc), rows());
    }
    console.log(`[db] moved: the state and ${backups.length} backups from ${source.describe()} to ${target.describe()}`);
    return true;
  } finally {
    await source.close().catch(() => {});
  }
}

/**
 * A sign-in unused for this long expires. Staff portals hold money and other
 * people's data, so theirs go quickly; the admin's also end after a working
 * day however busy.
 */
const HOUR = 3_600_000;
const IDLE_MS = { driver: 60 * 24 * HOUR, operator: 12 * HOUR, business: 12 * HOUR, api: 12 * HOUR, admin: Number(process.env.ADMIN_IDLE_MINUTES || 30) * 60_000 };
const MAX_AGE_MS = { admin: 12 * HOUR };
/** Only a hash of each sign-in token is stored: a copied database opens no session. */
export const hashToken = raw => crypto.createHash('sha256').update(String(raw)).digest('hex');
/** A real server: Render, or NODE_ENV=production. */
export const REAL_SERVER = process.env.NODE_ENV === 'production' || !!process.env.RENDER;
const staff2fa = process.env.STAFF_REQUIRE_2FA ?? process.env.ADMIN_REQUIRE_2FA ?? '';
const STAFF_2FA = staff2fa === 'true' || (staff2fa !== 'false' && REAL_SERVER);
/** DEMO_STAFF=true keeps the demo network, fleet and partner logins for showing the portals; never the admin. */
export const DEMO_STAFF = process.env.DEMO_STAFF === 'true';
const DEMO_STAFF_LOGINS = new Set(DEMO_ACCOUNTS.filter(a => a.portal !== 'driver').map(a => `${a.portal}:${a.login}`));
export const isDemoStaff = account => DEMO_STAFF_LOGINS.has(`${account?.portal}:${account?.login}`);

/**
 * The store reviewers' company login (Voli Business in the App Store and Google
 * Play): REVIEW_BUSINESS_LOGIN, a company manager's email. The reviewers cannot
 * read codes off our phone, so this one login works without the second factor.
 * Use it only for a test company with play money and no real people in it.
 */
const REVIEW_BUSINESS_LOGIN = String(process.env.REVIEW_BUSINESS_LOGIN ?? '').trim().toLowerCase();
export const isReviewCompany = account => !!REVIEW_BUSINESS_LOGIN && account?.portal === 'business' && String(account.login ?? '').toLowerCase() === REVIEW_BUSINESS_LOGIN;
/**
 * Everyone but drivers holds money or other people's data, so on a real
 * server they work only with a second factor. The demo staff kept for showing
 * the portals are spared: they could not share one phone.
 */
export function twoFactorRequired(account) {
  if (!account || account.portal === 'driver' || !STAFF_2FA) return false;
  if (isReviewCompany(account)) return false;
  return account.portal === 'admin' || !(DEMO_STAFF && isDemoStaff(account));
}
/**
 * How long changes wait before they are written. Turning them into JSON holds the
 * server for that moment, so the wait grows with that cost and saving takes at most
 * a tenth of the time. Usually a save is a few rows and goes within a quarter of a
 * second; shutdown saves at once.
 */
export const saveDelay = (stringifyMs = 0) => Math.min(15_000, Math.max(250, Math.round(stringifyMs * 10)));

/** Devices one account may stay signed in on. */
const TOKENS_PER_ACCOUNT = 20;

/** Rows read back from Postgres number new records this far past the stored ones (see ListTable.loaded). */
const RID_GAP = 1_000_000;

/** A record as JSON, even one that holds a loop (that one is reported, the loop left out). */
function jsonOf(obj) {
  try {
    return JSON.stringify(obj) ?? 'null';
  } catch (err) {
    report(err, 'db.json');
    const seen = new WeakSet();
    return JSON.stringify(obj, (_k, v) => (v !== null && typeof v === 'object' ? (seen.has(v) ? undefined : (seen.add(v), v)) : v)) ?? 'null';
  }
}

/**
 * The working copy of the data, in memory, and its saving.
 *
 * Handlers change `db.data` synchronously, as they always did, and call save().
 * The collections in TABLES (server/store.js) keep track of which of their
 * records changed (server/rows.js); a save writes those rows, and the small
 * document with the rest when it changed, in one transaction. Saves are
 * debounced, run one after another, and each turns what it writes into JSON in
 * one go, so a save is a consistent picture even while the server keeps working.
 */
class Database {
  constructor() {
    this.store = openStore(process.env.DATABASE_URL || '', DATA_DIR);
    this.data = null;
    this.tables = new Map();
    this.flushTimer = null;
    this.writing = Promise.resolve();
    this.listeners = new Set();
    // Records added or put in as plain objects the code still holds: compared with their JSON for a while.
    this.watched = new Map();
    this.saveStats = { saves: 0, rows: 0, maxRows: 0, maxCommitMs: 0, maxCollectMs: 0, docBytes: 0 };
    this.watchTimer = null;
    this.lastDocJson = null;
    this.tracker = {
      changed: () => this.save(),
      watch: (table, root, obj = root) => this.#watch(table, root, obj),
    };
    this.serialize = (name, key, ord, obj) => {
      const json = jsonOf(obj);
      const w = this.watched.get(obj);
      if (w) w.json = json;
      return rowFor(name, key, ord, obj, json);
    };
    this.ready = this.#init();
  }

  async #init() {
    // Copied from the old database first, when moving to a new one; a failure stops the start.
    await migrateInto(this.store, process.env.MIGRATE_FROM_DATABASE_URL || '');
    let head = null;
    try {
      head = await this.store.loadHead();
    } catch (err) {
      // A database we cannot reach must not be silently replaced with seed data.
      if (this.store instanceof PostgresStore) throw err;
      console.warn('[db] load failed, reseeding:', err.message);
    }
    if (head && head.doc.__v === SCHEMA_VERSION) {
      if (head.format === 'tables') {
        this.#install(head.doc, false);
        const sink = (name, key, ord, obj) => this.tables.get(name)?.load(key, ord, obj);
        sink.restart = () => this.#install(head.doc, false);
        await this.store.loadRows(sink);
        for (const t of this.tables.values()) t.loaded(this.store instanceof PostgresStore ? RID_GAP : 0);
        this.lastDocJson = this.#docJson();
        // A collection moved out of the document into its new table: both are written at once.
        if (this.docMoved) {
          this.docMoved = false;
          this.lastDocJson = null;
          this.save();
        }
      } else {
        // The whole state in one document, as before 19.12.2026: a copy of it goes
        // into the backups first, then it is written as rows, in one transaction.
        // Tables that already hold rows mean the move was made, and an older server
        // wrote its document since: moving again would put its state over the rows.
        // After a deliberate rollback to the old version, MOVE_AGAIN=true moves its newer document over the rows.
        if (process.env.MOVE_AGAIN !== 'true' && (await this.store.hasRows?.())) {
          throw new Error('[db] the tables hold data but the document is in the old format (an older server wrote it after the move). Nothing done: check, then restore with scripts/restore-backup.mjs, or set MOVE_AGAIN=true to move this document over the rows');
        }
        const kept = await this.store.keepLegacy(head);
        this.#install(head.doc);
        await this.#writeAll();
        this.store.retireLegacy?.();
        console.log(`[db] moved into tables: ${this.#sizes()}; the copy from before is kept as ${kept}`);
        this.#holdDocument();
      }
      freshDemoPhotos(this.data);
      demoRatesAt5(this.data);
    } else {
      if (head) console.log(`[db] schema ${head.doc.__v} != ${SCHEMA_VERSION}, reseeding`);
      this.#install(carry(head?.doc ?? null, seed()));
      await this.#writeAll();
      this.store.retireLegacy?.();
    }
    console.log(`[db] ready · ${this.store.describe()}`);
  }

  /**
   * During a deploy the previous server runs on for a while and, on its way out,
   * saves its whole one-document state over the new small document. For a few
   * minutes after the move the document is written again every 20 seconds, so
   * the last word is this server's.
   */
  #holdDocument(ms = 5 * 60_000) {
    const until = Date.now() + ms;
    const timer = setInterval(() => {
      if (Date.now() > until) return clearInterval(timer);
      this.lastDocJson = null;
      this.save();
    }, 20_000);
    timer.unref?.();
  }

  /** `db.data` for a state: the small document as it is, the big collections as tables. */
  #install(state, fill = true) {
    this.tables = new Map();
    this.docMoved = false;
    this.watched.clear();
    const data = {};
    for (const [k, v] of Object.entries(state ?? {})) if (!TABLES[k] && k !== '__store') data[k] = v;
    for (const [name, def] of Object.entries(TABLES)) {
      const table = def.kind === 'list' ? new ListTable(name, def, this.tracker) : new KeyedTable(name, def, this.tracker);
      if (fill) table.fill(name === 'pointBalances' && !state?.pointBalances ? pointSums(state?.points) : state?.[name]);
      // A collection that became a table after this store was made is still in its
      // document: its records move into the table with the next save.
      else if (state && Object.hasOwn(state, name) && state[name] !== null && typeof state[name] === 'object') {
        table.fill(state[name]);
        table.rewrite = true;
        this.docMoved = true;
      }
      this.tables.set(name, table);
      // Always there, never replaced: `db.data.tokens = list` puts the list's records in the table.
      Object.defineProperty(data, name, { get: () => table.container, set: v => table.replace(v), enumerable: true, configurable: false });
    }
    this.data = data;
  }

  #sizes() {
    return [...this.tables.values()].map(t => `${t.size} ${t.name}`).join(', ');
  }

  /** The small document: everything but the tables. */
  #docJson() {
    const doc = { __store: STORE_FORMAT };
    for (const k of Object.keys(this.data)) if (!this.tables.has(k)) doc[k] = this.data[k];
    return JSON.stringify(doc);
  }

  /** Everything written at once: a new or moved state. */
  async #writeAll() {
    const docJson = this.#docJson();
    const tables = [...this.tables.values()];
    const serialize = this.serialize;
    await this.store.replaceAll(docJson, (function* () {
      for (const t of tables) yield* t.rows(serialize);
    })());
    for (const t of tables) {
      t.dirty.clear();
      t.deleted?.clear();
      t.rewrite = false;
    }
    this.lastDocJson = docJson;
  }

  /**
   * A plain object the code may still hold (a record it inserted, an object it
   * put into one): compared with what was written, now and then, for WATCH_MS.
   * Most code changes such an object at once or never, so the checks start every
   * second and grow apart, up to a minute: few checks for many new records.
   */
  #watch(table, root, obj) {
    const now = Date.now();
    const w = this.watched.get(obj);
    if (w) {
      w.until = now + WATCH_MS;
      w.root = root;
      w.table = table;
      w.step = 1000;
      w.next = now + 1000;
    } else this.watched.set(obj, { table, root, json: undefined, until: now + WATCH_MS, step: 1000, next: now + 1000 });
    if (!this.watchTimer) {
      this.watchTimer = setInterval(() => this.#sweep('due'), 1000);
      this.watchTimer.unref?.();
    }
  }

  /**
   * Watched objects that changed since they were last written: their records are
   * saved again. `new` only notes how the newly watched look as they are written;
   * `due` checks those whose time has come; `all` checks every one (a flush).
   */
  #sweep(mode = 'all') {
    const now = Date.now();
    let changed = false;
    for (const [obj, w] of this.watched) {
      if (w.until < now || this.tables.get(w.table.name) !== w.table) {
        this.watched.delete(obj);
        continue;
      }
      if (!w.table.isMember(w.root)) continue;
      if (mode === 'new' && w.json !== undefined) continue;
      if (mode === 'due' && w.json !== undefined && w.next > now) continue;
      const json = jsonOf(obj);
      // Values inside the record that are indexed may have changed behind the traps.
      if (json !== w.json) w.table.recheck?.(w.root);
      if (w.json !== undefined && json !== w.json) {
        w.table.markDirty(w.root);
        changed = true;
        w.step = 1000;
      } else if (w.json !== undefined) w.step = Math.min(w.step * 2, 60_000);
      w.next = now + w.step;
      w.json = json;
    }
    // Indexed fields changed on plain objects: the indexes follow on every pass.
    if (mode !== 'new') for (const t of this.tables.values()) t.settle?.();
    if (!this.watched.size && this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    if (changed) this.save();
  }

  /** What this save writes: changed rows, deleted ones, and the document if it changed. */
  #collect() {
    const t0 = performance.now();
    // Objects watched since the last save get the JSON they are written with as their mark.
    this.#sweep('new');
    const tables = [];
    for (const t of this.tables.values()) {
      const part = t.collect(this.serialize);
      if (part) tables.push(part);
    }
    const docJson = this.#docJson();
    const doc = docJson !== this.lastDocJson ? docJson : null;
    this.stringifyMs = performance.now() - t0;
    if (!tables.length && doc === null) return null;
    if (doc !== null) this.lastDocJson = docJson;
    return { doc, tables };
  }

  #queueWrite() {
    this.writing = this.writing.then(async () => {
      const batch = this.#collect();
      if (!batch) return;
      try {
        const t0 = performance.now();
        await this.store.commit(batch);
        const st = this.saveStats;
        const rows = batch.tables.reduce((n, t) => n + t.upserts.length + t.deletes.length, 0);
        st.saves++;
        st.rows += rows;
        st.maxRows = Math.max(st.maxRows, rows);
        st.maxCommitMs = Math.max(st.maxCommitMs, Math.round(performance.now() - t0));
        st.maxCollectMs = Math.max(st.maxCollectMs, Math.round(this.stringifyMs));
        if (batch.doc !== null) st.docBytes = batch.doc.length;
        this.saveError = null;
        this.saveReported = false;
        this.failingSince = null;
        // The local journal has grown well past the data: written again compact, from memory.
        if (this.store.needsCompaction?.()) await this.#writeAll();
      } catch (err) {
        // Nothing of it was written: the same records go into the next save, as they are then.
        for (const part of batch.tables) this.tables.get(part.name)?.requeue(part.requeue);
        if (batch.doc !== null) this.lastDocJson = null;
        // A restart or recovery of the database takes seconds to a minute and is
        // retried below; the team hears only when writes keep failing past a minute.
        this.failingSince ??= Date.now();
        if (Date.now() - this.failingSince > 60_000 && !this.saveReported) {
          report(err, 'db.save');
          this.saveReported = true;
        }
        this.saveError = err;
        console.warn('[db] persist failed:', err.message);
        // The database may be restarting (Render maintenance): try again shortly, so
        // the changes are not left waiting for the next one.
        if (!this.retryTimer) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.save();
          }, 10_000);
          this.retryTimer.unref?.();
        }
      }
    });
    return this.writing;
  }

  /** How the saves went since the start: for the stress test and the admin's checks. */
  get stats() {
    return { ...this.saveStats, watched: this.watched.size, docBytes: this.saveStats.docBytes || this.lastDocJson?.length || 0 };
  }

  /** Where the data lives and whether the last write reached it. */
  health() {
    return { storage: this.store instanceof PostgresStore ? 'postgres' : 'file', saving: !this.saveError };
  }

  /** Debounced flush — callers mutate `db.data` then call this. */
  save() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.#queueWrite();
    }, saveDelay(this.stringifyMs));
  }

  /** Writes anything pending right now; awaited on shutdown. */
  async flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.#sweep();
    await this.#queueWrite();
    await this.writing;
  }

  async close() {
    await this.flush();
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    await this.store.close();
  }

  reset() {
    this.#install(carry(this.data, seed()));
    for (const t of this.tables.values()) t.rewrite = true;
    this.lastDocJson = null;
    void this.#queueWrite();
    return this.data;
  }

  /**
   * A consistent copy of everything for a backup, item by item: `{ doc }`, then
   * `{ name, key, json }` per record in order. From Postgres, what was committed
   * at one moment (the server keeps working meanwhile); otherwise from memory at once.
   */
  async exportTo(write) {
    await this.flush();
    if (this.store.exportTo) return this.store.exportTo(write);
    const items = [{ doc: JSON.parse(this.#docJson()) }];
    for (const t of this.tables.values()) for (const r of t.rows(this.serialize)) items.push({ name: r.name, key: r.key, json: r.json });
    for (const item of items) await write(item);
  }

  /** How many records each table holds. */
  counts() {
    return Object.fromEntries([...this.tables.values()].map(t => [t.name, t.size]));
  }

  nextId(counter, prefix) {
    const n = this.data.counters[counter]++;
    this.save();
    return `${prefix}${n}`;
  }

  // ---- collection helpers -------------------------------------------------

  all(collection) {
    return this.data[collection] ?? [];
  }

  find(collection, predicate) {
    return this.all(collection).find(predicate) ?? null;
  }

  /** A record by id: from an index for the tables (the first with that id, as find would give). */
  byId(collection, id) {
    const t = this.tables.get(collection);
    if (t?.kind === 'list') return t.byId(id);
    if (t) return Object.hasOwn(t.container, id) ? t.container[id] : null;
    return this.find(collection, item => item.id === id);
  }

  /**
   * The records of a table whose `field` is `value`, in the table's order (newest
   * first), from an index kept as they change: a person's charges, payments, sign-ins.
   */
  rowsOf(collection, field, value) {
    const t = this.tables.get(collection);
    if (t?.kind === 'list') return t.rowsBy(field, value);
    return this.all(collection).filter(item => item?.[field] === value);
  }

  /** A driver, network or company account by how it signs in: from the index by login. */
  accountByLogin(portal, login) {
    if (login === undefined || login === null || login === '') return null;
    return this.rowsOf('accounts', 'login', login).find(a => a.portal === portal) ?? null;
  }

  /** Takes a record out of its collection; for the tables, found by its number, not by a scan. */
  remove(collection, record) {
    const t = this.tables.get(collection);
    const i = t?.kind === 'list' ? t.positionOf(record) : this.all(collection).indexOf(record);
    if (i < 0) return false;
    this.data[collection].splice(i, 1);
    this.save();
    return true;
  }

  /** Signs an account out everywhere; `keep` (a stored token hash) stays signed in. */
  dropTokens(accountId, keep = null) {
    for (const t of this.rowsOf('tokens', 'accountId', accountId)) if (t.token !== keep) this.remove('tokens', t);
  }

  /** Adds a record first in its collection; for the tables, returns the tracked record to keep working with. */
  insert(collection, doc) {
    this.data[collection].unshift(doc);
    this.save();
    return this.data[collection][0];
  }

  update(collection, id, patch) {
    const item = this.byId(collection, id);
    if (!item) return null;
    Object.assign(item, patch);
    this.save();
    return item;
  }

  // ---- auth ---------------------------------------------------------------

  verifyPassword(account, password) {
    const expected = Buffer.from(account.hash, 'hex');
    const actual = crypto.scryptSync(password, account.salt, 32);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }

  issueToken(account, req = null) {
    const token = crypto.randomBytes(24).toString('hex');
    const now = new Date().toISOString();
    this.data.tokens.unshift({
      token: hashToken(token),
      accountId: account.id,
      portal: account.portal,
      issued: now,
      lastSeen: now,
      // Shown in the account's device list, nothing else.
      agent: String(req?.get?.('user-agent') ?? '').slice(0, 200),
    });
    // Sign-ins expire when idle (IDLE_MS); the cap only guards memory, per account.
    const mine = this.rowsOf('tokens', 'accountId', account.id);
    for (const t of mine.slice(TOKENS_PER_ACCOUNT)) this.remove('tokens', t);
    this.save();
    return token;
  }

  /** The stored sign-in for a raw token; one kept in plain text from before is hashed on the way. */
  #entryOf(raw) {
    const hash = hashToken(raw);
    const tokens = this.tables.get('tokens');
    // A plain-text token from before hashing was 48 hex characters. A stored hash
    // (64) must never work as a token itself, or a leaked backup would sign anyone in.
    const legacy = String(raw).length !== 64 ? tokens.byId(String(raw)) : null;
    const entry = tokens.byId(hash) ?? (legacy && legacy.token.length !== 64 ? legacy : null);
    if (entry && entry.token !== hash) {
      entry.token = hash;
      this.save();
    }
    return entry ?? null;
  }

  resolveToken(token) {
    if (!token) return null;
    const entry = this.#entryOf(token);
    if (!entry) return null;
    const seen = Date.parse(entry.lastSeen ?? entry.issued);
    const idle = IDLE_MS[entry.portal] ?? IDLE_MS.driver;
    const maxAge = MAX_AGE_MS[entry.portal];
    if (Date.now() - seen > idle || (maxAge && Date.now() - Date.parse(entry.issued) > maxAge)) {
      this.revokeToken(token);
      return null;
    }
    // Recorded at most every minute, so reads do not turn into writes.
    if (Date.now() - seen > 60_000) {
      entry.lastSeen = new Date().toISOString();
      this.save();
    }
    const account = this.byId('accounts', entry.accountId);
    return account ? { account, entry } : null;
  }

  revokeToken(token) {
    const tokens = this.tables.get('tokens');
    const entry = tokens.byId(hashToken(token)) ?? tokens.byId(String(token));
    if (!entry) return;
    entry.revoked = true;
    this.remove('tokens', entry);
    this.save();
  }
}

export const db = new Database();

/** Strips secrets before an account is sent to a client. */
export function publicAccount(account) {
  if (!account) return null;
  const { salt, hash, otp, twoFactor, oauth, invite, ...safe } = account;
  // Never ship the TOTP secret; the client only needs to know it is on. Of
  // Google and Apple only which are linked, not the ids they gave.
  return { ...safe, twoFactorEnabled: !!twoFactor?.enabled, twoFactorRequired: twoFactorRequired(account), linked: Object.keys(oauth ?? {}) };
}
