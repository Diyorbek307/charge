import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { seed, SCHEMA_VERSION, freshDemoPhotos, demoRatesAt5, DEMO_ACCOUNTS } from './seed.js';
import { report } from './monitoring.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '.data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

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
 * JSON file on local disk. Written to a temp file and renamed, so a crash
 * mid-write never leaves a truncated database. Fine for local development;
 * on Render's free tier the disk is wiped on every restart.
 */
/** Collections looked up by id on every request: kept in an index (see #indexed). */
const INDEXED = new Set(['accounts', 'sessions']);

class FileStore {
  describe() {
    return `file ${DB_FILE}`;
  }

  async load() {
    if (!fs.existsSync(DB_FILE)) return null;
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  }

  async write(json) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${DB_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, DB_FILE);
  }

  // Backups (server/backup.js): gzipped copies in DATA_DIR/backups.
  #backupDir() {
    return path.join(DATA_DIR, 'backups');
  }
  async saveBackup(name, gz, meta) {
    fs.mkdirSync(this.#backupDir(), { recursive: true });
    fs.writeFileSync(path.join(this.#backupDir(), name), gz);
    fs.writeFileSync(path.join(this.#backupDir(), `${name}.meta.json`), JSON.stringify(meta));
  }
  async listBackups() {
    if (!fs.existsSync(this.#backupDir())) return [];
    return fs.readdirSync(this.#backupDir())
      .filter(f => f.endsWith('.meta.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(this.#backupDir(), f), 'utf8')))
      .sort((a, b) => b.takenAt.localeCompare(a.takenAt));
  }
  async readBackup(name) {
    const file = path.join(this.#backupDir(), path.basename(name));
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
  }
  async pruneBackups(keep) {
    for (const old of (await this.listBackups()).slice(keep)) {
      for (const f of [old.name, `${old.name}.meta.json`]) fs.rmSync(path.join(this.#backupDir(), f), { force: true });
    }
  }

  async close() {}
}

/**
 * Postgres. The whole document lives in one JSONB row: the app already works
 * on an in-memory document with debounced saves, so this buys real durability
 * without rewriting every handler around queries.
 *
 * DATABASE_URL=postgres://… uses node-postgres (Neon, Supabase, Render PG).
 * DATABASE_URL=pglite://<dir> uses PGlite, an embedded Postgres, for tests.
 */
class PostgresStore {
  constructor(url) {
    this.url = url;
    this.client = null;
  }

  describe() {
    return this.url.startsWith('pglite:') ? 'pglite (embedded postgres)' : `postgres ${this.url.replace(/\/\/[^@]*@/, '//***@')}`;
  }

  async #connect() {
    if (this.client) return this.client;
    if (this.url.startsWith('pglite:')) {
      const { PGlite } = await import('@electric-sql/pglite');
      const dir = this.url.slice('pglite://'.length);
      this.pglite = dir ? new PGlite(dir) : new PGlite();
      this.client = { query: (text, params) => this.pglite.query(text, params) };
    } else {
      const { default: pg } = await import('pg');
      // A host without a dot is a private-network name (Render's internal URL,
      // a Docker service): no TLS there. Public hosts are always encrypted.
      const host = new URL(this.url).hostname;
      const local = /^(localhost|127\.0\.0\.1)$/.test(host) || !host.includes('.') || /sslmode=disable/.test(this.url);
      this.pool = new pg.Pool({
        connectionString: this.url,
        max: 3,
        // Idle connections the database closes on its side are dropped here first, and kept alive meanwhile.
        idleTimeoutMillis: 15_000,
        keepAlive: true,
        ssl: local ? false : { rejectUnauthorized: process.env.PGSSL_NO_VERIFY !== 'true' },
      });
      // A pooled connection that dies while idle must not take the server down.
      this.pool.on('error', err => console.warn('[db] idle connection closed:', err.message));
      this.client = { query: (text, params) => this.pool.query(text, params) };
    }
    return this.client;
  }

  /**
   * The tables, made on every load attempt and before the first write: a first
   * attempt that failed half-way (a dropped connection, a file briefly locked)
   * must not leave the next one reading a table that was never made.
   */
  async #tables() {
    const client = await this.#connect();
    if (this.tablesReady) return client;
    await client.query(
      `CREATE TABLE IF NOT EXISTS onecharge_state (
         id integer PRIMARY KEY,
         doc jsonb NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    // The state as gzipped JSON. Postgres only stores the bytes: parsing a
    // multi-megabyte jsonb on every save took more memory than a small
    // database has, and it restarted ("recovery mode") on deploys.
    // onecharge_state keeps the last jsonb copy, read only until the first save here.
    await this.client.query(
      `CREATE TABLE IF NOT EXISTS onecharge_doc (
         id integer PRIMARY KEY,
         gz bytea NOT NULL,
         size integer NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    this.tablesReady = true;
    return client;
  }

  async load() {
    // A database that is restarting ("recovery mode", a dropped connection) comes back
    // within a minute or two: wait for it instead of crashing the server on start.
    for (let attempt = 0; ; attempt++) {
      try {
        const client = await this.#tables();
        const { rows } = await client.query('SELECT gz FROM onecharge_doc WHERE id = 1');
        if (rows[0]?.gz) return JSON.parse((await gunzip(Buffer.from(rows[0].gz))).toString('utf8'));
        // Not yet moved: the jsonb copy, as text so Postgres does not rebuild it.
        const old = await client.query('SELECT doc::text AS doc FROM onecharge_state WHERE id = 1');
        return old.rows[0]?.doc ? JSON.parse(old.rows[0].doc) : null;
      } catch (err) {
        const transient = /terminated|recovery mode|starting up|shutting down|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|Connection|socket|closed|does not exist/i.test(String(err?.message));
        if (attempt >= 8 || !transient) throw err;
        this.tablesReady = false;
        console.warn(`[db] load failed (${err.message}), retrying`);
        await new Promise(r => setTimeout(r, Math.min(15_000, 2000 * 2 ** attempt)));
      }
    }
  }

  async write(json) {
    // A connection the database had already closed: the pool drops it and opens a
    // fresh one. Several pooled connections may be dead at once, so a few tries, spaced out.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#upsert(json);
      } catch (err) {
        if (attempt >= 3 || !/terminated|ECONNRESET|EPIPE|ETIMEDOUT|Connection|socket|closed/i.test(String(err?.message))) throw err;
        await new Promise(r => setTimeout(r, 300 * 2 ** attempt));
      }
    }
  }

  async #upsert(json) {
    const client = await this.#tables();
    const gz = await gzip(Buffer.from(json, 'utf8'));
    await client.query(
      `INSERT INTO onecharge_doc (id, gz, size, updated_at) VALUES (1, $1, $2, now())
       ON CONFLICT (id) DO UPDATE SET gz = EXCLUDED.gz, size = EXCLUDED.size, updated_at = now()`,
      [gz, json.length],
    );
  }

  // Backups (server/backup.js): gzipped copies in their own table.
  async #backups() {
    const client = await this.#connect();
    await client.query(
      `CREATE TABLE IF NOT EXISTS onecharge_backups (
         name text PRIMARY KEY,
         taken_at timestamptz NOT NULL,
         meta jsonb NOT NULL,
         gz bytea NOT NULL
       )`,
    );
    return client;
  }
  async saveBackup(name, gz, meta) {
    const client = await this.#backups();
    await client.query('INSERT INTO onecharge_backups (name, taken_at, meta, gz) VALUES ($1, $2, $3::jsonb, $4) ON CONFLICT (name) DO UPDATE SET meta = EXCLUDED.meta, gz = EXCLUDED.gz', [name, meta.takenAt, JSON.stringify(meta), gz]);
  }
  async listBackups() {
    const client = await this.#backups();
    const { rows } = await client.query('SELECT meta FROM onecharge_backups ORDER BY taken_at DESC');
    return rows.map(r => r.meta);
  }
  async readBackup(name) {
    const client = await this.#backups();
    const { rows } = await client.query('SELECT gz FROM onecharge_backups WHERE name = $1', [name]);
    return rows[0] ? Buffer.from(rows[0].gz) : null;
  }
  async pruneBackups(keep) {
    const client = await this.#backups();
    await client.query('DELETE FROM onecharge_backups WHERE name NOT IN (SELECT name FROM onecharge_backups ORDER BY taken_at DESC LIMIT $1)', [keep]);
  }

  /** Whether this database already holds the state (any copy of it). */
  async hasState() {
    const client = await this.#tables();
    const a = await client.query('SELECT 1 FROM onecharge_doc WHERE id = 1');
    if (a.rows.length) return true;
    const b = await client.query('SELECT 1 FROM onecharge_state WHERE id = 1');
    return b.rows.length > 0;
  }

  /** Every backup as stored, for copying to another database. */
  async allBackups() {
    const client = await this.#backups();
    const { rows } = await client.query('SELECT name, meta, gz FROM onecharge_backups ORDER BY taken_at');
    return rows.map(r => ({ name: r.name, meta: r.meta, gz: Buffer.from(r.gz) }));
  }

  async close() {
    await this.pool?.end();
    await this.pglite?.close();
  }
}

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
    const state = await source.load();
    if (!state) throw new Error('в старой базе нет данных — перенос остановлен, чтобы не начать с пустой');
    const backups = await source.allBackups();
    for (const b of backups) await target.saveBackup(b.name, b.gz, b.meta);
    await target.write(JSON.stringify(state));
    console.log(`[db] moved: the state and ${backups.length} backups from ${source.describe()} to ${target.describe()}`);
    return state;
  } finally {
    await source.close().catch(() => {});
  }
}

/**
 * In-memory document store with pluggable persistence.
 *
 * Handlers mutate `db.data` synchronously and call save(); writes are
 * debounced, serialised through a promise chain so they never overlap, and
 * snapshotted at flush time so later mutations cannot tear a write.
 */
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
 * How long changes wait before the whole state is written. Every write turns all of it
 * into JSON, and the server answers nobody meanwhile: on a big database that is half a
 * second. So the wait grows with that cost and saving takes at most a tenth of the time.
 * A small database still saves within a quarter of a second; shutdown saves at once.
 */
export const saveDelay = (stringifyMs = 0) => Math.min(15_000, Math.max(250, Math.round(stringifyMs * 10)));

/** Devices one account may stay signed in on. */
const TOKENS_PER_ACCOUNT = 20;

class Database {
  constructor() {
    const url = process.env.DATABASE_URL || '';
    this.store = url ? new PostgresStore(url) : new FileStore();
    this.data = null;
    this.flushTimer = null;
    this.writing = Promise.resolve();
    this.listeners = new Set();
    this.ready = this.#init();
  }

  async #init() {
    let loaded = null;
    // Copied from the old database first, when moving to a new one; a failure stops the start.
    await migrateInto(this.store, process.env.MIGRATE_FROM_DATABASE_URL || '');
    try {
      loaded = await this.store.load();
    } catch (err) {
      // A database we cannot reach must not be silently replaced with seed data.
      if (this.store instanceof PostgresStore) throw err;
      console.warn('[db] load failed, reseeding:', err.message);
    }
    if (loaded && loaded.__v === SCHEMA_VERSION) {
      this.data = loaded;
      freshDemoPhotos(this.data);
      demoRatesAt5(this.data);
    } else {
      if (loaded) console.log(`[db] schema ${loaded.__v} != ${SCHEMA_VERSION}, reseeding`);
      this.data = carry(loaded, seed());
      await this.store.write(JSON.stringify(this.data));
    }
    console.log(`[db] ready · ${this.store.describe()}`);
  }

  #queueWrite() {
    const t = performance.now();
    const json = JSON.stringify(this.data);
    this.stringifyMs = performance.now() - t;
    this.writing = this.writing
      .then(() => this.store.write(json))
      .then(() => {
        this.saveError = null;
        this.saveReported = false;
        this.failingSince = null;
      })
      .catch(err => {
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
      });
    return this.writing;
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
      await this.#queueWrite();
    }
    await this.writing;
  }

  async close() {
    await this.flush();
    await this.store.close();
  }

  reset() {
    this.data = carry(this.data, seed());
    void this.#queueWrite();
    return this.data;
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

  byId(collection, id) {
    if (INDEXED.has(collection)) return this.#indexed(collection, id);
    return this.find(collection, item => item.id === id);
  }

  /**
   * Accounts and charges by id without scanning them all: every request looks
   * one up. The index is only a hint. A hit is checked against the item, a list
   * that was replaced (filter) is indexed again, and a miss falls back to the
   * scan. Nothing removes accounts or charges in place (splice), so a hit is
   * never a removed one.
   */
  #indexes = new Map(); // collection -> { list, map: id -> item }
  #indexed(collection, id) {
    const list = this.all(collection);
    let ix = this.#indexes.get(collection);
    if (!ix || ix.list !== list) {
      const map = new Map();
      for (const item of list) if (!map.has(item.id)) map.set(item.id, item);
      ix = { list, map };
      this.#indexes.set(collection, ix);
    }
    const hit = ix.map.get(id);
    if (hit && hit.id === id) return hit;
    // Added since (insert puts new ones first), or not there at all.
    const found = list.find(item => item.id === id) ?? null;
    if (found) ix.map.set(id, found);
    return found;
  }

  /** A sign-in by its stored hash, the same way: revokeToken marks what it takes out. */
  #tokenIndex = { list: null, map: new Map() };
  #tokenByHash(hash) {
    const list = this.data.tokens;
    if (this.#tokenIndex.list !== list) {
      const map = new Map();
      for (const t of list) if (!map.has(t.token)) map.set(t.token, t);
      this.#tokenIndex = { list, map };
    }
    const hit = this.#tokenIndex.map.get(hash);
    if (hit && !hit.revoked && hit.token === hash) return hit;
    const found = list.find(t => t.token === hash) ?? null;
    if (found) this.#tokenIndex.map.set(hash, found);
    return found;
  }

  insert(collection, doc) {
    this.data[collection].unshift(doc);
    this.save();
    return doc;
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
    const mine = this.data.tokens.filter(t => t.accountId === account.id);
    if (mine.length > TOKENS_PER_ACCOUNT) {
      const drop = new Set(mine.slice(TOKENS_PER_ACCOUNT).map(t => t.token));
      this.data.tokens = this.data.tokens.filter(t => !drop.has(t.token));
    }
    this.save();
    return token;
  }

  /** The stored sign-in for a raw token; one kept in plain text from before is hashed on the way. */
  #entryOf(raw) {
    const hash = hashToken(raw);
    // A plain-text token from before hashing was 48 hex characters. A stored hash
    // (64) must never work as a token itself, or a leaked backup would sign anyone in.
    const legacy = String(raw).length !== 64 ? this.data.tokens.find(t => t.token === raw && t.token.length !== 64) : null;
    const entry = this.#tokenByHash(hash) ?? legacy;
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
    const hash = hashToken(token);
    const i = this.data.tokens.findIndex(t => t.token === hash || t.token === token);
    if (i >= 0) {
      this.data.tokens[i].revoked = true;
      this.data.tokens.splice(i, 1);
      this.save();
    }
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
