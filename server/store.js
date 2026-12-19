import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/**
 * Where the data lives. Nothing here starts a server or holds the data in
 * memory: server/db.js keeps the working copy, scripts/restore-backup.mjs
 * writes a copy back, and both go through these stores.
 *
 * The collections that grow with every driver are tables, one row per record;
 * only the rows that changed are written. Everything else (stations, networks,
 * settings, counters: small and shared) stays one gzipped document.
 *
 * `list` collections are arrays in the app. Their order matters (new records go
 * first, and the code reads "the latest" as the first match), so each row has a
 * `rid`: rows sorted by rid are the array. `keyed` collections are objects by
 * owner (a wallet per account): the key is the row's key.
 *
 * `cols` are copied out of the record into their own columns, for the indexes
 * and for anyone reading the tables with SQL; the record itself is `doc`.
 */
export const TABLES = {
  accounts: { kind: 'list', id: 'id', cols: { id: 'id', portal: 'portal', login: 'login', org_id: 'orgId' }, indexes: [['id'], ['portal', 'login'], ['org_id']] },
  tokens: { kind: 'list', id: 'token', cols: { token: 'token', account_id: 'accountId' }, indexes: [['token'], ['account_id']] },
  sessions: { kind: 'list', id: 'id', cols: { id: 'id', user_id: 'userId', operator_id: 'operatorId', station_id: 'stationId', status: 'status', start: 'start' }, indexes: [['id'], ['user_id'], ['operator_id', 'start'], ['station_id'], ['status']] },
  transactions: { kind: 'list', id: 'id', cols: { id: 'id', session_id: 'sessionId', user_id: 'userId', time: 'time' }, indexes: [['id'], ['session_id'], ['user_id']] },
  payments: { kind: 'list', id: 'id', cols: { id: 'id', user_id: 'userId', wallet_id: 'walletId', status: 'status', created: 'created' }, indexes: [['id'], ['user_id'], ['status']] },
  bookings: { kind: 'list', id: 'id', cols: { id: 'id', user_id: 'userId', station_id: 'stationId', status: 'status' }, indexes: [['id'], ['user_id'], ['station_id', 'status']] },
  points: { kind: 'list', id: 'id', cols: { id: 'id', user_id: 'userId', ts: 'ts' }, indexes: [['user_id']] },
  wallets: { kind: 'keyed' },
  inbox: { kind: 'keyed' },
  pointBalances: { kind: 'keyed', table: 'point_balances' },
  // Bonus money per driver ({ grants }), and the list of every grant and spend.
  bonuses: { kind: 'keyed' },
  bonusLedger: { kind: 'list', table: 'bonus_ledger', id: 'id', cols: { id: 'id', user_id: 'userId', ts: 'ts' }, indexes: [['user_id']] },
  // Networks paid directly: each driver's balances there, and every top-up, charge and refund.
  networkWallets: { kind: 'keyed', table: 'network_wallets' },
  // Pay-later charging: each driver's consent and face (one row each), and every debt.
  creditProfiles: { kind: 'list', table: 'credit_profiles', id: 'userId', cols: { user_id: 'userId' }, indexes: [['user_id']] },
  creditDebts: { kind: 'list', table: 'credit_debts', id: 'id', cols: { id: 'id', user_id: 'userId', session_id: 'sessionId', due_at: 'dueAt' }, indexes: [['user_id'], ['session_id']] },
  directLedger: { kind: 'list', table: 'direct_ledger', id: 'id', cols: { id: 'id', operator_id: 'operatorId', user_id: 'userId', at: 'at' }, indexes: [['operator_id'], ['user_id']] },
};
/** The document's mark that its big collections live in the tables. */
export const STORE_FORMAT = 2;

const sqlName = name => `onecharge_${TABLES[name].table ?? name.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)}`;
const colsOf = name => Object.keys(TABLES[name].cols ?? {});

/** A record's own columns, as text (a bad date or number in a record must never stop a save). */
function colValues(name, obj) {
  const cols = TABLES[name].cols;
  if (!cols) return [];
  return Object.values(cols).map(field => {
    const v = obj?.[field];
    return v === undefined || v === null ? null : String(v);
  });
}

/** One row ready for a store: its key (rid or owner), order, columns and JSON. */
export function rowFor(name, key, ord, obj, json = JSON.stringify(obj)) {
  return { name, key, ord, cols: colValues(name, obj), json };
}

/** A driver's points as a running sum, where an old copy has only the history. */
export function pointSums(points) {
  const sums = {};
  for (const p of Array.isArray(points) ? points : []) sums[p.userId] = (sums[p.userId] ?? 0) + p.delta;
  return sums;
}

/**
 * The whole state as the old single document had it, split: the document
 * without the big collections, and their rows in order.
 */
export function splitDocument(state) {
  const doc = { __store: STORE_FORMAT };
  for (const [k, v] of Object.entries(state ?? {})) if (!TABLES[k] && k !== '__store') doc[k] = v;
  const sources = {};
  for (const [name, def] of Object.entries(TABLES)) {
    let v = state?.[name];
    if (name === 'pointBalances' && (v === undefined || v === null)) v = pointSums(state?.points);
    sources[name] = def.kind === 'list' ? (Array.isArray(v) ? v : []) : v && typeof v === 'object' ? v : {};
  }
  function* rows() {
    for (const [name, def] of Object.entries(TABLES)) {
      if (def.kind === 'list') {
        let rid = 0;
        for (const obj of sources[name]) if (obj && typeof obj === 'object') yield rowFor(name, ++rid, null, obj);
      } else {
        let ord = 0;
        for (const [key, obj] of Object.entries(sources[name])) yield rowFor(name, key, ++ord, obj);
      }
    }
  }
  return { doc, sources, rows };
}

/** How many records a whole state holds, for backups and the restore script. */
export function tableCounts(sources) {
  return Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, Array.isArray(v) ? v.length : Object.keys(v ?? {}).length]));
}

/**
 * JSON that Postgres takes as jsonb. It refuses the NUL character and half of a
 * surrogate pair, both of which a person can type into a name; one such row would
 * stop every later save. Only those are touched, and only when present.
 */
export function pgSafe(json) {
  if (!json.includes('\\u0000') && !/\\ud[89a-f]/i.test(json)) return json;
  return json
    .replace(/(?<!\\)((?:\\\\)*)\\u0000/g, '$1')
    .replace(/(?<!\\)((?:\\\\)*)(\\ud[89ab][0-9a-f]{2})(?!\\ud[c-f][0-9a-f]{2})/gi, '$1\\ufffd')
    .replace(/(?<!\\ud[89ab][0-9a-f]{2})(?<!\\)((?:\\\\)*)\\ud[c-f][0-9a-f]{2}/gi, '$1\\ufffd');
}

const chunks = (xs, n) => {
  const out = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

// ───────────────────────────────── Files ─────────────────────────────────

/** Lines of a file, read in pieces: a journal can be bigger than one string may be. */
function* fileLines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let rest = Buffer.alloc(0);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      let chunk = Buffer.concat([rest, buf.subarray(0, n)]);
      let at;
      while ((at = chunk.indexOf(10)) >= 0) {
        yield chunk.subarray(0, at).toString('utf8');
        chunk = chunk.subarray(at + 1);
      }
      rest = Buffer.from(chunk);
    }
    if (rest.length) yield rest.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Local development and tests: a journal in DATA_DIR. Every save appends the
 * rows that changed and a commit mark; reading replays the journal, and a save
 * cut short (a crash mid-write) has no mark, so it is skipped whole. The journal
 * is rewritten compact when it grows well past the data. An older db.json (the
 * whole state as one document) is read once and moved over.
 */
export class FileStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'store.ndjson');
    this.legacyFile = path.join(dir, 'db.json');
    this.appended = 0;
    this.base = 0;
  }

  describe() {
    return `file ${this.file}`;
  }

  async loadHead() {
    if (fs.existsSync(this.file)) {
      this.#replay();
      if (!this.state.doc) return null;
      // Mostly superseded lines: written again compact before work starts.
      const size = fs.statSync(this.file).size;
      if (size > 4e6 && size > 3 * this.state.bytes) this.#rewriteFromState();
      return { doc: this.state.doc, format: 'tables' };
    }
    if (fs.existsSync(this.legacyFile)) {
      const text = fs.readFileSync(this.legacyFile, 'utf8');
      return { doc: JSON.parse(text), format: 'legacy', text };
    }
    return null;
  }

  #replay() {
    const tables = new Map(Object.keys(TABLES).map(n => [n, new Map()]));
    let doc = null;
    let bytes = 0;
    let pending = [];
    const apply = ops => {
      for (const op of ops) {
        if ('d' in op) doc = op.d;
        else if (op.x) tables.get(op.t)?.clear();
        else {
          const t = tables.get(op.t);
          if (!t) continue;
          const key = 'r' in op ? op.r : op.k;
          if ('v' in op) t.set(key, { ord: t.get(key)?.ord ?? op.o ?? 0, v: op.v });
          else t.delete(key);
        }
      }
    };
    for (const line of fileLines(this.file)) {
      if (!line) continue;
      let op;
      try {
        op = JSON.parse(line);
      } catch {
        break; // a line cut short by a crash: only ever the last one
      }
      bytes += line.length;
      if (op.c) {
        apply(pending);
        pending = [];
      } else pending.push(op);
    }
    this.state = { doc, tables, bytes };
    this.base = fs.statSync(this.file).size;
    this.appended = 0;
  }

  /** Rewrites the journal from what was replayed, keeping only the live rows. */
  #rewriteFromState() {
    const { doc, tables } = this.state;
    const self = this;
    function* rows() {
      for (const [name, t] of tables) {
        const def = TABLES[name];
        const entries = [...t].sort(def.kind === 'list' ? (a, b) => a[0] - b[0] : (a, b) => a[1].ord - b[1].ord);
        for (const [key, { ord, v }] of entries) yield rowFor(name, key, ord, v);
      }
    }
    self.#writeAll(JSON.stringify(doc), rows());
  }

  async loadRows(sink) {
    for (const [name, t] of this.state?.tables ?? []) {
      const def = TABLES[name];
      const entries = [...t].sort(def.kind === 'list' ? (a, b) => a[0] - b[0] : (a, b) => a[1].ord - b[1].ord);
      t.clear();
      for (const [key, { ord, v }] of entries) sink(name, key, ord, v);
    }
    this.state = null;
  }

  #line(row) {
    return TABLES[row.name].kind === 'list' ? `{"t":"${row.name}","r":${row.key},"v":${row.json}}\n` : `{"t":"${row.name}","k":${JSON.stringify(row.key)},"o":${row.ord},"v":${row.json}}\n`;
  }

  async commit(batch) {
    let text = '';
    if (batch.doc !== null) text += `{"d":${batch.doc}}\n`;
    for (const t of batch.tables) {
      if (t.rewrite) text += `{"t":"${t.name}","x":1}\n`;
      for (const key of t.deletes) text += TABLES[t.name].kind === 'list' ? `{"t":"${t.name}","r":${key}}\n` : `{"t":"${t.name}","k":${JSON.stringify(key)}}\n`;
      for (const row of t.upserts) text += this.#line(row);
    }
    if (!text) return;
    text += '{"c":1}\n';
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.file, text);
    this.appended += text.length;
  }

  /** The journal has grown well past the data: the server writes it again from memory. */
  needsCompaction() {
    return this.appended > Math.max(16e6, 2 * this.base);
  }

  #writeAll(docJson, rows) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    let size = 0;
    try {
      let buf = '';
      const out = s => {
        buf += s;
        if (buf.length > 1 << 20) {
          fs.writeSync(fd, buf);
          size += Buffer.byteLength(buf);
          buf = '';
        }
      };
      for (const name of Object.keys(TABLES)) out(`{"t":"${name}","x":1}\n`);
      out(`{"d":${docJson}}\n`);
      for (const row of rows) out(this.#line(row));
      out('{"c":1}\n');
      fs.writeSync(fd, buf);
      size += Buffer.byteLength(buf);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
    this.base = size;
    this.appended = 0;
  }

  /** Everything at once: the move from the old format, a reseed, a restored copy. */
  async replaceAll(docJson, rows) {
    // Rows may come from an async source (a backup being read): gathered per piece.
    if (rows && typeof rows[Symbol.asyncIterator] === 'function') {
      const all = [];
      for await (const r of rows) all.push(r);
      rows = all;
    }
    this.#writeAll(docJson, rows ?? []);
  }

  /** The old one-document file goes into the backups before anything replaces it. */
  async keepLegacy(head) {
    const gz = zlib.gzipSync(head.text);
    const takenAt = new Date().toISOString();
    const name = `voli-before-tables-${takenAt.slice(0, 19).replace(/[:T]/g, '-')}.json.gz`;
    await this.saveBackup(name, gz, legacyMeta(name, takenAt, gz, head.doc));
    return name;
  }

  /** After the move the old file stays only under another name, never read again. */
  retireLegacy() {
    if (fs.existsSync(this.legacyFile)) fs.renameSync(this.legacyFile, `${this.legacyFile}.before-tables`);
  }

  async hasState() {
    return fs.existsSync(this.file) || fs.existsSync(this.legacyFile);
  }

  // Backups (server/backup.js): gzipped copies in DATA_DIR/backups.
  #backupDir() {
    return path.join(this.dir, 'backups');
  }
  async saveBackup(name, gz, meta) {
    fs.mkdirSync(this.#backupDir(), { recursive: true });
    fs.writeFileSync(path.join(this.#backupDir(), name), gz);
    fs.writeFileSync(path.join(this.#backupDir(), `${name}.meta.json`), JSON.stringify(meta));
  }
  async listBackups() {
    if (!fs.existsSync(this.#backupDir())) return [];
    return fs
      .readdirSync(this.#backupDir())
      .filter(f => f.endsWith('.meta.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(this.#backupDir(), f), 'utf8')))
      .sort((a, b) => b.takenAt.localeCompare(a.takenAt));
  }
  async readBackup(name) {
    const file = path.join(this.#backupDir(), path.basename(name));
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
  }
  async pruneBackups(keep) {
    const regular = (await this.listBackups()).filter(b => !b.keep);
    for (const old of regular.slice(keep)) {
      for (const f of [old.name, `${old.name}.meta.json`]) fs.rmSync(path.join(this.#backupDir(), f), { force: true });
    }
  }
  async allBackups() {
    const list = await this.listBackups();
    return Promise.all(list.reverse().map(async meta => ({ name: meta.name, meta, gz: await this.readBackup(meta.name) })));
  }

  async close() {}
}

function legacyMeta(name, takenAt, gz, state) {
  const { sources } = splitDocument(state);
  const counts = { ...tableCounts(sources) };
  for (const k of ['stations', 'operators', 'leads']) counts[k] = Array.isArray(state?.[k]) ? state[k].length : 0;
  return {
    name,
    takenAt,
    by: 'перенос в таблицы',
    bytes: gz.length,
    sha256: crypto.createHash('sha256').update(gz).digest('hex'),
    counts,
    verified: true,
    offsite: null,
    // The copy from before the move is kept: the nightly rotation does not remove it.
    keep: true,
  };
}

// ──────────────────────────────── Postgres ────────────────────────────────

const TRANSIENT = /terminated|recovery mode|starting up|shutting down|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|Connection|socket|closed/i;
const PART = 8 << 20;

/**
 * Postgres. DATABASE_URL=postgres://… uses node-postgres (Render, Neon, any
 * Postgres 12+); DATABASE_URL=pglite://<dir> uses PGlite, an embedded Postgres,
 * for tests. Plain SQL only, nothing specific to one host: the data can move to
 * any Postgres (the planned move to a server in Uzbekistan).
 *
 *   onecharge_doc          the small document, gzipped (id = 1)
 *   onecharge_<collection> a row per record (see TABLES)
 *   onecharge_backups      the nightly copies; big ones in onecharge_backup_parts
 *   onecharge_state        the jsonb document from before 20.11.2026, read only if nothing newer exists
 */
export class PostgresStore {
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

  /** Runs `fn(query)` in one transaction: all of it is written, or none. */
  async #tx(fn) {
    await this.#connect();
    if (this.pglite) return this.pglite.transaction(tx => fn((text, params) => tx.query(text, params)));
    const c = await this.pool.connect();
    let broken = false;
    try {
      await c.query('BEGIN');
      const out = await fn((text, params) => c.query(text, params));
      await c.query('COMMIT');
      return out;
    } catch (err) {
      broken = TRANSIENT.test(String(err?.message));
      await c.query('ROLLBACK').catch(() => (broken = true));
      throw err;
    } finally {
      // A connection that failed mid-way is thrown away, not given to the next save.
      c.release(broken);
    }
  }

  /**
   * The tables, made on every load attempt and before the first write: a first
   * attempt that failed half-way must not leave the next one reading a table
   * that was never made.
   */
  async #tables() {
    const client = await this.#connect();
    if (this.tablesReady) return client;
    await client.query(`CREATE TABLE IF NOT EXISTS onecharge_state (id integer PRIMARY KEY, doc jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
    // Gzipped JSON: Postgres only stores the bytes (a multi-megabyte jsonb once restarted a small database).
    await client.query(`CREATE TABLE IF NOT EXISTS onecharge_doc (id integer PRIMARY KEY, gz bytea NOT NULL, size integer NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
    for (const [name, def] of Object.entries(TABLES)) {
      const t = sqlName(name);
      if (def.kind === 'list') {
        const cols = colsOf(name).map(c => `${c} text`).join(', ');
        await client.query(`CREATE TABLE IF NOT EXISTS ${t} (rid bigint PRIMARY KEY, ${cols}, doc jsonb NOT NULL)`);
        for (const ix of def.indexes) await client.query(`CREATE INDEX IF NOT EXISTS ${t}_${ix.join('_')} ON ${t} (${ix.join(', ')})`);
      } else {
        await client.query(`CREATE TABLE IF NOT EXISTS ${t} (key text PRIMARY KEY, ord bigint NOT NULL, doc jsonb NOT NULL)`);
        await client.query(`CREATE INDEX IF NOT EXISTS ${t}_ord ON ${t} (ord)`);
      }
    }
    this.tablesReady = true;
    return client;
  }

  /** The document, and whether the big collections are in it (the old format) or in the tables. */
  async loadHead() {
    // A database that is restarting ("recovery mode", a dropped connection) comes back
    // within a minute or two: wait for it instead of crashing the server on start.
    for (let attempt = 0; ; attempt++) {
      try {
        const client = await this.#tables();
        const { rows } = await client.query('SELECT gz FROM onecharge_doc WHERE id = 1');
        if (rows[0]?.gz) {
          const gz = Buffer.from(rows[0].gz);
          const doc = JSON.parse((await gunzip(gz)).toString('utf8'));
          return doc.__store === STORE_FORMAT ? { doc, format: 'tables' } : { doc, format: 'legacy', gz };
        }
        // Older still: the jsonb copy, as text so Postgres does not rebuild it.
        const old = await client.query('SELECT doc::text AS doc FROM onecharge_state WHERE id = 1');
        return old.rows[0]?.doc ? { doc: JSON.parse(old.rows[0].doc), format: 'legacy', text: old.rows[0].doc } : null;
      } catch (err) {
        if (attempt >= 8 || !(TRANSIENT.test(String(err?.message)) || /does not exist/.test(String(err?.message)))) throw err;
        this.tablesReady = false;
        console.warn(`[db] load failed (${err.message}), retrying`);
        await new Promise(r => setTimeout(r, Math.min(15_000, 2000 * 2 ** attempt)));
      }
    }
  }

  /** Every row, in order, a piece at a time. */
  async *#rowsOf(query, name) {
    const def = TABLES[name];
    const t = sqlName(name);
    let after = null;
    for (;;) {
      const { rows } =
        def.kind === 'list'
          ? await query(`SELECT rid, doc::text AS doc FROM ${t}${after ? ' WHERE rid > $1::bigint' : ''} ORDER BY rid LIMIT 5000`, after ? [after.rid] : [])
          : await query(`SELECT key, ord, doc::text AS doc FROM ${t}${after ? ' WHERE (ord, key) > ($1::bigint, $2)' : ''} ORDER BY ord, key LIMIT 5000`, after ? [after.ord, after.key] : []);
      for (const r of rows) yield def.kind === 'list' ? { key: Number(r.rid), ord: null, json: r.doc } : { key: r.key, ord: Number(r.ord), json: r.doc };
      if (rows.length < 5000) return;
      const last = rows[rows.length - 1];
      after = { rid: String(last.rid), ord: String(last.ord), key: last.key };
    }
  }

  async loadRows(sink) {
    for (let attempt = 0; ; attempt++) {
      try {
        const client = await this.#tables();
        const q = (text, params) => client.query(text, params);
        for (const name of Object.keys(TABLES)) {
          for await (const r of this.#rowsOf(q, name)) sink(name, r.key, r.ord, JSON.parse(r.json));
        }
        return;
      } catch (err) {
        // Nothing reached the app yet on a failed attempt: db.js starts the rows over.
        if (attempt >= 5 || !TRANSIENT.test(String(err?.message))) throw err;
        console.warn(`[db] reading rows failed (${err.message}), retrying`);
        sink.restart?.();
        await new Promise(r => setTimeout(r, Math.min(15_000, 2000 * 2 ** attempt)));
      }
    }
  }

  /** Every row of every table as stored, for copying to another database. */
  async *rows() {
    const client = await this.#tables();
    const q = (text, params) => client.query(text, params);
    for (const name of Object.keys(TABLES)) {
      for await (const r of this.#rowsOf(q, name)) yield rowFor(name, r.key, r.ord, JSON.parse(r.json), r.json);
    }
  }

  async #upsert(q, name, rows) {
    const t = sqlName(name);
    const def = TABLES[name];
    for (const part of chunks(rows, 2000)) {
      const json = pgSafe(`[${part.map(r => `[${def.kind === 'list' ? r.key : `${JSON.stringify(r.key)},${r.ord}`},${r.cols.map(c => JSON.stringify(c)).join(',')}${r.cols.length ? ',' : ''}${r.json}]`).join(',')}]`);
      if (def.kind === 'list') {
        const cols = colsOf(name);
        const pick = cols.map((_, i) => `x->>${i + 1}`).join(', ');
        await q(
          `INSERT INTO ${t} (rid, ${cols.join(', ')}, doc) SELECT (x->>0)::bigint, ${pick}, x->${cols.length + 1} FROM jsonb_array_elements($1::jsonb) AS e(x)
           ON CONFLICT (rid) DO UPDATE SET ${cols.map(c => `${c} = EXCLUDED.${c}`).join(', ')}, doc = EXCLUDED.doc`,
          [json],
        );
      } else {
        await q(`INSERT INTO ${t} (key, ord, doc) SELECT x->>0, (x->>1)::bigint, x->2 FROM jsonb_array_elements($1::jsonb) AS e(x) ON CONFLICT (key) DO UPDATE SET doc = EXCLUDED.doc`, [json]);
      }
    }
  }

  async #delete(q, name, keys) {
    const t = sqlName(name);
    const list = TABLES[name].kind === 'list';
    for (const part of chunks(keys, 5000)) {
      await q(list ? `DELETE FROM ${t} WHERE rid IN (SELECT value::bigint FROM jsonb_array_elements_text($1::jsonb))` : `DELETE FROM ${t} WHERE key IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))`, [JSON.stringify(part.map(String))]);
    }
  }

  async #writeDoc(q, docJson) {
    await q(
      `INSERT INTO onecharge_doc (id, gz, size, updated_at) VALUES (1, $1, $2, now())
       ON CONFLICT (id) DO UPDATE SET gz = EXCLUDED.gz, size = EXCLUDED.size, updated_at = now()`,
      [await gzip(Buffer.from(docJson, 'utf8')), docJson.length],
    );
  }

  /** One save: the rows that changed and the document, in one transaction. */
  async commit(batch) {
    // A connection the database had already closed: the pool drops it and opens a
    // fresh one. Several pooled connections may be dead at once, so a few tries, spaced out.
    for (let attempt = 0; ; attempt++) {
      try {
        await this.#tables();
        return await this.#tx(async q => {
          for (const t of batch.tables) {
            if (t.rewrite) await q(`DELETE FROM ${sqlName(t.name)}`);
            if (t.deletes.length) await this.#delete(q, t.name, t.deletes);
            if (t.upserts.length) await this.#upsert(q, t.name, t.upserts);
          }
          if (batch.doc !== null) await this.#writeDoc(q, batch.doc);
        });
      } catch (err) {
        if (attempt >= 3 || !TRANSIENT.test(String(err?.message))) throw err;
        await new Promise(r => setTimeout(r, 300 * 2 ** attempt));
      }
    }
  }

  /** Everything at once (the move from the old format, a reseed, a copy restored), in one transaction. */
  async replaceAll(docJson, rows) {
    await this.#tables();
    await this.#tx(async q => {
      for (const name of Object.keys(TABLES)) await q(`DELETE FROM ${sqlName(name)}`);
      const pending = new Map();
      const flush = async name => {
        const list = pending.get(name);
        if (list?.length) await this.#upsert(q, name, list);
        pending.set(name, []);
      };
      for await (const row of rows ?? []) {
        if (!pending.has(row.name)) pending.set(row.name, []);
        const list = pending.get(row.name);
        list.push(row);
        if (list.length >= 2000) await flush(row.name);
      }
      for (const name of pending.keys()) await flush(name);
      await this.#writeDoc(q, docJson);
    });
  }

  /** The copy of the old one-document state goes into the backups before the move. */
  async keepLegacy(head) {
    const gz = head.gz ?? (await gzip(Buffer.from(head.text, 'utf8')));
    const takenAt = new Date().toISOString();
    const name = `voli-before-tables-${takenAt.slice(0, 19).replace(/[:T]/g, '-')}.json.gz`;
    await this.saveBackup(name, gz, legacyMeta(name, takenAt, gz, head.doc));
    return name;
  }

  /**
   * A consistent copy for the nightly backup, read in one REPEATABLE READ
   * transaction: what the saves committed at one moment, while the server keeps working.
   */
  async exportTo(write) {
    await this.#tables();
    await this.#tx(async q => {
      if (!this.pglite) await q('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const { rows } = await q('SELECT gz FROM onecharge_doc WHERE id = 1');
      const doc = rows[0]?.gz ? JSON.parse((await gunzip(Buffer.from(rows[0].gz))).toString('utf8')) : {};
      await write({ doc });
      for (const name of Object.keys(TABLES)) {
        for await (const r of this.#rowsOf(q, name)) await write({ name, key: r.key, json: r.json });
      }
    });
  }

  // Backups (server/backup.js): gzipped copies in their own table; big ones in 8 MB parts.
  async #backups() {
    const client = await this.#connect();
    if (this.backupsReady) return client;
    await client.query(`CREATE TABLE IF NOT EXISTS onecharge_backups (name text PRIMARY KEY, taken_at timestamptz NOT NULL, meta jsonb NOT NULL, gz bytea NOT NULL)`);
    await client.query(`CREATE TABLE IF NOT EXISTS onecharge_backup_parts (name text NOT NULL, part integer NOT NULL, data bytea NOT NULL, PRIMARY KEY (name, part))`);
    this.backupsReady = true;
    return client;
  }
  async saveBackup(name, gz, meta) {
    await this.#backups();
    await this.#tx(async q => {
      await q('DELETE FROM onecharge_backup_parts WHERE name = $1', [name]);
      const whole = gz.length <= PART;
      await q('INSERT INTO onecharge_backups (name, taken_at, meta, gz) VALUES ($1, $2, $3::jsonb, $4) ON CONFLICT (name) DO UPDATE SET meta = EXCLUDED.meta, gz = EXCLUDED.gz', [name, meta.takenAt, JSON.stringify(meta), whole ? gz : Buffer.alloc(0)]);
      if (!whole) for (let i = 0; i * PART < gz.length; i++) await q('INSERT INTO onecharge_backup_parts (name, part, data) VALUES ($1, $2, $3)', [name, i, gz.subarray(i * PART, (i + 1) * PART)]);
    });
  }
  async listBackups() {
    const client = await this.#backups();
    const { rows } = await client.query('SELECT meta FROM onecharge_backups ORDER BY taken_at DESC');
    return rows.map(r => r.meta);
  }
  async readBackup(name) {
    const client = await this.#backups();
    const { rows } = await client.query('SELECT gz FROM onecharge_backups WHERE name = $1', [name]);
    if (!rows[0]) return null;
    const gz = Buffer.from(rows[0].gz);
    if (gz.length) return gz;
    const parts = await client.query('SELECT data FROM onecharge_backup_parts WHERE name = $1 ORDER BY part', [name]);
    return Buffer.concat(parts.rows.map(r => Buffer.from(r.data)));
  }
  async pruneBackups(keep) {
    const client = await this.#backups();
    await client.query(
      `DELETE FROM onecharge_backups WHERE COALESCE(meta->>'keep', 'false') <> 'true'
         AND name NOT IN (SELECT name FROM onecharge_backups WHERE COALESCE(meta->>'keep', 'false') <> 'true' ORDER BY taken_at DESC LIMIT $1)`,
      [keep],
    );
    await client.query('DELETE FROM onecharge_backup_parts WHERE name NOT IN (SELECT name FROM onecharge_backups)');
  }

  /** Whether this database already holds the state (any copy of it). */
  async hasState() {
    const client = await this.#tables();
    const a = await client.query('SELECT 1 FROM onecharge_doc WHERE id = 1');
    if (a.rows.length) return true;
    const b = await client.query('SELECT 1 FROM onecharge_state WHERE id = 1');
    return b.rows.length > 0;
  }

  /** Whether any table already holds rows: the move into tables was made here. */
  async hasRows() {
    const client = await this.#tables();
    for (const name of Object.keys(TABLES)) {
      if ((await client.query(`SELECT 1 FROM ${sqlName(name)} LIMIT 1`)).rows.length) return true;
    }
    return false;
  }

  /** Every backup as stored, for copying to another database. */
  async allBackups() {
    const client = await this.#backups();
    const { rows } = await client.query('SELECT name, meta FROM onecharge_backups ORDER BY taken_at');
    return Promise.all(rows.map(async r => ({ name: r.name, meta: r.meta, gz: await this.readBackup(r.name) })));
  }

  async close() {
    await this.pool?.end();
    await this.pglite?.close();
  }
}

export const openStore = (url, dir) => (url ? new PostgresStore(url) : new FileStore(dir));

/**
 * The whole state as one object, as the old single document had it. For tests
 * and scripts on small data only: the server never builds this.
 */
export async function readWholeState(store) {
  const head = await store.loadHead();
  if (!head) return null;
  if (head.format === 'legacy') return head.doc;
  const state = { ...head.doc };
  delete state.__store;
  for (const [name, def] of Object.entries(TABLES)) state[name] = def.kind === 'list' ? [] : {};
  await store.loadRows((name, key, _ord, obj) => {
    if (TABLES[name].kind === 'list') state[name].push(obj);
    else state[name][key] = obj;
  });
  return state;
}

/** Writes a whole state (the shape readWholeState gives) in place of what the store holds. */
export async function writeWholeState(store, state) {
  const { doc, rows } = splitDocument(state);
  await store.replaceAll(JSON.stringify(doc), rows());
}
