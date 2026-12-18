/**
 * The big collections in memory, knowing which of their records changed.
 *
 * The code reads and changes records the way it always did: `db.data.sessions`
 * is an array, `db.data.wallets[id]` an object, a record is changed by setting
 * a field. Behind that:
 *
 *   - a list collection is a RowList, an Array whose push/unshift/splice/…
 *     note what came and went (filter, map and the like give plain arrays);
 *   - a keyed collection (wallets by owner) is a Proxy over an object;
 *   - every record is a Proxy over the record itself: setting a field anywhere
 *     in it, however deep, marks the record changed. Reads go straight through,
 *     and JSON.stringify sees the plain record (toJSON), so answers cost the same.
 *
 * A save then writes only the changed records (server/db.js, server/store.js).
 *
 * One blind spot: an object the code made itself and added (`list.unshift(x)`)
 * is kept behind a Proxy, but the code still holds `x`, and setting a field on
 * `x` itself goes around it. Such records are compared with their last saved
 * JSON at every save for a few minutes after they were added (WATCH_MS);
 * db.insert() returns the tracked record, so the code can switch to it.
 */

export const RAW = Symbol('voli.raw');
const TABLE = Symbol('voli.table');
/** How long a record added from a plain object is also checked by comparison. */
export const WATCH_MS = 5 * 60_000;

const isObj = v => v !== null && typeof v === 'object';
/** The record behind a tracked one; anything else as it is. */
export const unwrap = v => (isObj(v) && v[RAW]) || v;

// JSON.stringify asks a value for toJSON: a tracked record answers with itself, unwrapped.
function toJSON() {
  return this[RAW];
}
// indexOf and includes on an array inside a record compare the records, not their wrappers.
const BY_IDENTITY = new Set(['indexOf', 'includes', 'lastIndexOf']);
const byIdentity = (t, name) => (x, ...rest) => Array.prototype[name].call(t, unwrap(x), ...rest);
/**
 * A plain object put into a record (not one read out of a record): the code that
 * made it may change it later through its own reference, so it is watched.
 */
const fresh = (v, raw) => (isObj(raw) && v === raw ? raw : null);
const plainDescriptor = d => ('value' in d ? { ...d, value: unwrap(d.value) } : d);

/** An object or array inside a record: changing it marks the record (root). */
const nestedTraps = {
  get(t, p) {
    if (p === RAW) return t;
    if (p === 'toJSON') return toJSON;
    if (BY_IDENTITY.has(p) && Array.isArray(t)) return byIdentity(t, p);
    const v = t[p];
    return isObj(v) ? nested(v, this.root, this.table) : v;
  },
  set(t, p, v) {
    const raw = unwrap(v);
    if (t[p] === raw && !isObj(raw)) return true;
    t[p] = raw;
    this.table.touch(this.root, undefined, undefined, undefined, fresh(v, raw));
    return true;
  },
  deleteProperty(t, p) {
    if (Object.hasOwn(t, p)) {
      delete t[p];
      this.table.touch(this.root);
    }
    return true;
  },
  defineProperty(t, p, d) {
    if (!Reflect.defineProperty(t, p, plainDescriptor(d))) return false;
    this.table.touch(this.root, undefined, undefined, undefined, fresh(d.value, unwrap(d.value)));
    return true;
  },
};
const nested = (v, root, table) => new Proxy(v, { __proto__: nestedTraps, root, table });

/** The traps of a table's records: one set per table. */
function recordTraps(table) {
  return {
    get(t, p) {
      if (p === RAW) return t;
      if (p === TABLE) return table;
      if (p === 'toJSON') return toJSON;
      if (BY_IDENTITY.has(p) && Array.isArray(t)) return byIdentity(t, p);
      const v = t[p];
      return isObj(v) ? nested(v, t, table) : v;
    },
    set(t, p, v, receiver) {
      const raw = unwrap(v);
      const old = t[p];
      if (old === raw && !isObj(raw)) return true;
      t[p] = raw;
      table.touch(t, p, old, receiver, fresh(v, raw));
      return true;
    },
    deleteProperty(t, p) {
      if (Object.hasOwn(t, p)) {
        const old = t[p];
        delete t[p];
        table.touch(t, p, old);
      }
      return true;
    },
    defineProperty(t, p, d) {
      const old = t[p];
      if (!Reflect.defineProperty(t, p, plainDescriptor(d))) return false;
      table.touch(t, p, old, undefined, fresh(d.value, unwrap(d.value)));
      return true;
    },
  };
}

/** A copy of a record, for when the same object would sit twice in a collection. */
const copyOf = obj => JSON.parse(JSON.stringify(obj));

function setHidden(t, sym, value) {
  if (Object.hasOwn(t, sym)) t[sym] = value;
  else Object.defineProperty(t, sym, { value, writable: true, configurable: true, enumerable: false });
}

/**
 * An Array that tells its table what was added and removed. Methods that make
 * new arrays (filter, map, slice, concat) make plain ones.
 */
export class RowList extends Array {
  static get [Symbol.species]() {
    return Array;
  }

  push(...items) {
    const table = this[TABLE];
    const w = items.map(x => table.wrap(x));
    for (const x of w) super.push(x);
    table.joined(w, 'end');
    return this.length;
  }

  unshift(...items) {
    const table = this[TABLE];
    const w = items.map(x => table.wrap(x));
    super.unshift(...w);
    table.joined(w, 'front');
    return this.length;
  }

  splice(...args) {
    const table = this[TABLE];
    if (args.length === 0) return [];
    const len = this.length;
    const s = Math.trunc(Number(args[0])) || 0;
    const start = s < 0 ? Math.max(len + s, 0) : Math.min(s, len);
    const w = args.slice(2).map(x => table.wrap(x));
    const removed = args.length === 1 ? super.splice(start) : super.splice(start, args[1], ...w);
    table.left(removed);
    if (w.length) table.joined(w, start === 0 ? 'front' : start + w.length === this.length ? 'end' : 'middle');
    return removed;
  }

  pop() {
    if (!this.length) return undefined;
    const x = super.pop();
    this[TABLE].left([x]);
    return x;
  }

  shift() {
    if (!this.length) return undefined;
    const x = super.shift();
    this[TABLE].left([x]);
    return x;
  }

  sort(compare) {
    super.sort(compare);
    this[TABLE].renumber();
    return this;
  }

  reverse() {
    super.reverse();
    this[TABLE].renumber();
    return this;
  }

  fill(...args) {
    const before = [...this];
    super.fill(...args);
    this[TABLE].replace([...this], before);
    return this;
  }

  copyWithin(...args) {
    const before = [...this];
    super.copyWithin(...args);
    this[TABLE].replace([...this], before);
    return this;
  }
}

/** Appends without telling anyone: loading rows that are already stored. */
const quietPush = (list, x) => Array.prototype.push.call(list, x);

/** A collection kept as an ordered list (accounts, sessions…). */
export class ListTable {
  constructor(name, def, tracker) {
    this.name = name;
    this.def = def;
    this.kind = 'list';
    this.tracker = tracker;
    this.rid = Symbol(`${name}.rid`);
    this.traps = recordTraps(this);
    this.list = new RowList();
    Object.defineProperty(this.list, TABLE, { value: this });
    this.low = 1;
    this.high = 0;
    this.dirty = new Set();
    this.deleted = new Set();
    this.rewrite = false;
    this.ids = null; // id -> the first record with it
    this.dupes = false;
    this.indexes = new Map(); // field -> Map(value -> { set, sorted })
  }

  get container() {
    return this.list;
  }

  /** A stored row, read back. */
  load(rid, _ord, obj) {
    if (!isObj(obj)) return;
    setHidden(obj, this.rid, rid);
    quietPush(this.list, new Proxy(obj, this.traps));
    if (rid < this.low) this.low = rid;
    if (rid > this.high) this.high = rid;
  }

  /**
   * After the stored rows: new ones are numbered well clear of the old. During a
   * deploy the old server still saves for a few seconds after the new one read
   * the rows, and the two must not number new records the same.
   */
  loaded(gap = 0) {
    this.low -= gap;
    this.high += gap;
  }

  /** The records of a state just made or moved (seed, old document): numbered in order. */
  fill(arr) {
    for (const obj of Array.isArray(arr) ? arr : []) if (isObj(obj)) this.load(this.high + 1, null, obj);
  }

  isMember(t) {
    return t[this.rid] !== undefined;
  }

  markDirty(t) {
    if (t[this.rid] !== undefined) this.dirty.add(t);
  }

  wrap(x) {
    if (!isObj(x)) return x;
    const inner = x[RAW];
    let raw = inner ?? x;
    if (inner && x[TABLE] === this && raw[this.rid] === undefined) return x; // ours, coming back
    // Already in the list (the same object twice), or not extendable: a copy of it.
    if (raw[this.rid] !== undefined || !Object.isExtensible(raw)) raw = copyOf(raw);
    if (!inner || raw !== inner) this.tracker.watch(this, raw);
    return new Proxy(raw, this.traps);
  }

  joined(items, where) {
    const rows = items.filter(isObj);
    if (!rows.length) return;
    if (where === 'middle') return this.renumber();
    const take = (p, rid) => {
      const t = p[RAW];
      setHidden(t, this.rid, rid);
      this.dirty.add(t);
      this.#indexAdd(p, t, where);
    };
    if (where === 'front') for (let i = rows.length - 1; i >= 0; i--) take(rows[i], --this.low);
    else for (const p of rows) take(p, ++this.high);
    this.tracker.changed();
  }

  left(items) {
    let any = false;
    for (const p of items) {
      if (!isObj(p)) continue;
      const t = p[RAW] ?? p;
      const rid = t[this.rid];
      if (rid === undefined) continue;
      t[this.rid] = undefined;
      this.deleted.add(rid);
      this.dirty.delete(t);
      this.#indexRemove(p, t);
      any = true;
    }
    if (any) this.tracker.changed();
  }

  /** The order changed in a way the numbers cannot follow: all numbered again, the table written whole. */
  renumber() {
    let rid = 0;
    for (const p of this.list) if (isObj(p)) setHidden(p[RAW], this.rid, ++rid);
    this.low = 1;
    this.high = rid;
    this.rewrite = true;
    this.dirty.clear();
    this.deleted.clear();
    this.ids = null;
    this.indexes.clear();
    this.tracker.changed();
  }

  /** `db.data.tokens = …`: a filtered list keeps its numbers; anything else is numbered again. */
  replace(next, before = null) {
    const cur = this.list;
    if (next === cur) return;
    const arr = Array.isArray(next) ? next : [];
    if (!before) {
      // Only removals, order kept (the usual list.filter(…)): the rest stay as they are.
      let j = 0;
      const gone = [];
      for (let i = 0; i < cur.length; i++) {
        if (j < arr.length && arr[j] === cur[i]) j++;
        else gone.push(cur[i]);
      }
      if (j === arr.length) {
        cur.length = 0;
        for (const p of arr) quietPush(cur, p);
        this.left(gone);
        return;
      }
    }
    const old = before ?? [...cur];
    for (const p of old) if (isObj(p)) p[RAW][this.rid] = undefined;
    cur.length = 0;
    for (const x of arr) quietPush(cur, this.wrap(x));
    this.renumber();
  }

  /** A record changed (from its traps). */
  touch(t, p, old, proxy, freshObj) {
    if (t[this.rid] === undefined) return; // not, or no longer, in the list
    this.dirty.add(t);
    if (freshObj) this.tracker.watch(this, t, freshObj);
    if (p !== undefined && ((this.ids && p === this.def.id) || this.indexes.has(p))) this.#reindex(t, p, old, proxy);
    this.tracker.changed();
  }

  // ── Indexes: by id, and by any field the code asks for (rowsBy). Rebuilt when the list is renumbered. ──

  #proxyOf(t) {
    // Only on the rare path (a field deleted, an id changed without the record at hand).
    return this.list.find(p => isObj(p) && p[RAW] === t);
  }

  byId(id) {
    if (!this.ids) {
      this.ids = new Map();
      for (const p of this.list) {
        if (!isObj(p)) continue;
        const k = p[RAW][this.def.id];
        if (k === undefined) continue;
        if (this.ids.has(k)) this.dupes = true;
        else this.ids.set(k, p);
      }
    }
    return this.ids.get(id) ?? null;
  }

  rowsBy(field, value) {
    let ix = this.indexes.get(field);
    if (!ix) {
      ix = new Map();
      for (const p of this.list) if (isObj(p)) this.#bucket(ix, p[RAW][field]).set.add(p);
      this.indexes.set(field, ix);
    }
    const b = ix.get(value);
    if (!b) return [];
    if (!b.sorted) b.sorted = [...b.set].sort((a, c) => a[RAW][this.rid] - c[RAW][this.rid]);
    return b.sorted.slice();
  }

  #bucket(ix, value) {
    let b = ix.get(value);
    if (!b) ix.set(value, (b = { set: new Set(), sorted: null }));
    return b;
  }

  #indexAdd(p, t, where) {
    if (this.ids) {
      const k = t[this.def.id];
      if (k !== undefined) {
        if (this.ids.has(k)) this.dupes = true;
        if (where === 'front' || !this.ids.has(k)) this.ids.set(k, p);
      }
    }
    for (const [field, ix] of this.indexes) {
      const b = this.#bucket(ix, t[field]);
      b.set.add(p);
      b.sorted = null;
    }
  }

  #indexRemove(p, t) {
    if (this.ids) {
      const k = t[this.def.id];
      if (this.ids.get(k) === p) {
        this.ids.delete(k);
        if (this.dupes) {
          const next = this.list.find(x => isObj(x) && x[RAW][this.def.id] === k);
          if (next) this.ids.set(k, next);
        }
      }
    }
    for (const [field, ix] of this.indexes) {
      const b = ix.get(t[field]);
      if (b?.set.delete(p)) {
        b.sorted = null;
        if (!b.set.size) ix.delete(t[field]);
      }
    }
  }

  #reindex(t, field, old, proxy) {
    const p = proxy?.[RAW] === t ? proxy : this.#proxyOf(t);
    if (!p) return;
    if (this.ids && field === this.def.id) {
      if (this.ids.get(old) === p) {
        this.ids.delete(old);
        if (this.dupes) {
          const next = this.list.find(x => isObj(x) && x[RAW][field] === old);
          if (next) this.ids.set(old, next);
        }
      }
      const k = t[field];
      const cur = this.ids.get(k);
      if (k !== undefined) {
        if (cur && cur !== p) this.dupes = true;
        if (!cur || cur[RAW][this.rid] > t[this.rid]) this.ids.set(k, p);
      }
    }
    const ix = this.indexes.get(field);
    if (!ix) return;
    const from = ix.get(old);
    if (from?.set.delete(p)) {
      from.sorted = null;
      if (!from.set.size) ix.delete(old);
    }
    const to = this.#bucket(ix, t[field]);
    to.set.add(p);
    to.sorted = null;
  }

  /** The rows to save, for the changed records; the deleted numbers. */
  collect(serialize) {
    const rows = [];
    if (this.rewrite) {
      for (const p of this.list) if (isObj(p)) rows.push(serialize(this.name, p[RAW][this.rid], null, p[RAW]));
      const out = { name: this.name, rewrite: true, upserts: rows, deletes: [], requeue: { rewrite: true } };
      this.rewrite = false;
      this.dirty.clear();
      this.deleted.clear();
      return out;
    }
    if (!this.dirty.size && !this.deleted.size) return null;
    const targets = [...this.dirty];
    for (const t of targets) {
      const rid = t[this.rid];
      if (rid !== undefined) rows.push(serialize(this.name, rid, null, t));
    }
    const deletes = [...this.deleted];
    this.dirty.clear();
    this.deleted.clear();
    return { name: this.name, rewrite: false, upserts: rows, deletes, requeue: { targets, deletes } };
  }

  /** A save that failed: what it carried is saved again next time, as it then is. */
  requeue({ rewrite, targets, deletes }) {
    if (rewrite) this.rewrite = true;
    for (const t of targets ?? []) if (t[this.rid] !== undefined) this.dirty.add(t);
    for (const rid of deletes ?? []) this.deleted.add(rid);
  }

  /** Every row in order, for a full write (reseed, compaction, a backup from memory). */
  *rows(serialize) {
    for (const p of this.list) if (isObj(p)) yield serialize(this.name, p[RAW][this.rid], null, p[RAW]);
  }

  get size() {
    return this.list.length;
  }
}

/** The traps of a keyed collection itself (`wallets[id] = …`, `delete inbox[id]`). */
function containerTraps(table) {
  return {
    get(t, p) {
      if (p === RAW) return t;
      if (p === TABLE) return table;
      return t[p];
    },
    set(t, p, v) {
      table.put(p, v);
      return true;
    },
    deleteProperty(t, p) {
      table.remove(p);
      return true;
    },
    defineProperty(t, p, d) {
      if ('value' in d) table.put(p, d.value);
      return true;
    },
  };
}

/** A collection kept as an object by owner (wallets, inbox, point balances). */
export class KeyedTable {
  constructor(name, def, tracker) {
    this.name = name;
    this.def = def;
    this.kind = 'keyed';
    this.tracker = tracker;
    this.key = Symbol(`${name}.key`);
    this.traps = recordTraps(this);
    this.target = {};
    this.proxy = new Proxy(this.target, containerTraps(this));
    this.dirty = new Set();
    this.rewrite = false;
    this.ordNext = 1;
  }

  get container() {
    return this.proxy;
  }

  #own(key) {
    return Object.hasOwn(this.target, key) ? this.target[key] : undefined;
  }

  #bind(key, obj) {
    setHidden(obj, this.key, key);
    return new Proxy(obj, this.traps);
  }

  load(key, ord, value) {
    this.target[key] = isObj(value) ? this.#bind(key, value) : value;
    if (ord >= this.ordNext) this.ordNext = ord + 1;
  }

  loaded() {}

  fill(obj) {
    for (const [key, value] of Object.entries(isObj(obj) ? obj : {})) this.load(key, this.ordNext, value);
  }

  isMember(t) {
    return t[this.key] !== undefined;
  }

  markDirty(t) {
    const key = t[this.key];
    if (key !== undefined) this.dirty.add(key);
  }

  put(key, v) {
    // Never a key: setting it would change what every owner's object inherits.
    if (typeof key === 'symbol' || key === '__proto__') return;
    const old = this.#own(key);
    let value = v;
    if (isObj(v)) {
      const inner = v[RAW];
      if (old !== undefined && isObj(old) && old[RAW] === (inner ?? v)) return; // the same record again
      let raw = inner ?? v;
      if (raw[this.key] !== undefined || !Object.isExtensible(raw)) raw = copyOf(raw);
      if (!inner || raw !== inner) this.tracker.watch(this, raw);
      value = this.#bind(key, raw);
    } else if (old === v && old !== undefined) return;
    if (isObj(old)) old[RAW][this.key] = undefined;
    this.target[key] = value;
    this.dirty.add(key);
    this.tracker.changed();
  }

  remove(key) {
    if (typeof key === 'symbol' || !Object.hasOwn(this.target, key)) return;
    const old = this.target[key];
    if (isObj(old)) old[RAW][this.key] = undefined;
    delete this.target[key];
    this.dirty.add(key);
    this.tracker.changed();
  }

  /** `db.data.pointBalances = sums`: keys that are gone are removed, the rest set. */
  replace(next) {
    if (next === this.proxy) return;
    const src = isObj(next) ? (next[RAW] ?? next) : {};
    for (const key of Object.keys(this.target)) if (!Object.hasOwn(src, key)) this.remove(key);
    for (const [key, v] of Object.entries(src)) this.put(key, v);
  }

  touch(t, p, old, proxy, freshObj) {
    const key = t[this.key];
    if (key === undefined) return;
    this.dirty.add(key);
    if (freshObj) this.tracker.watch(this, t, freshObj);
    this.tracker.changed();
  }

  collect(serialize) {
    const rows = [];
    if (this.rewrite) {
      let ord = 0;
      for (const [key, v] of Object.entries(this.target)) rows.push(serialize(this.name, key, ++ord, unwrap(v)));
      this.ordNext = ord + 1;
      this.rewrite = false;
      this.dirty.clear();
      return { name: this.name, rewrite: true, upserts: rows, deletes: [], requeue: { rewrite: true } };
    }
    if (!this.dirty.size) return null;
    const keys = [...this.dirty];
    const deletes = [];
    for (const key of keys) {
      if (Object.hasOwn(this.target, key)) rows.push(serialize(this.name, key, this.ordNext++, unwrap(this.target[key])));
      else deletes.push(key);
    }
    this.dirty.clear();
    return { name: this.name, rewrite: false, upserts: rows, deletes, requeue: { keys } };
  }

  requeue({ rewrite, keys }) {
    if (rewrite) this.rewrite = true;
    for (const k of keys ?? []) this.dirty.add(k);
  }

  *rows(serialize) {
    let ord = 0;
    for (const [key, v] of Object.entries(this.target)) yield serialize(this.name, key, ++ord, unwrap(v));
  }

  get size() {
    return Object.keys(this.target).length;
  }
}
