import crypto from 'node:crypto';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { TABLES, splitDocument } from './store.js';

/**
 * What a Voli backup is, with nothing else loaded: the restore script uses
 * this without starting a server or touching a database.
 *
 * Since 19.12.2026 a copy is gzipped lines, one record per line, so a copy of a
 * million drivers is never one string:
 *
 *   {"voli":"backup","format":2,"takenAt":"…"}
 *   {"doc":{…}}                               stations, networks, settings, counters…
 *   {"c":"accounts","v":{…}}                  a record of a list, in order
 *   {"c":"wallets","k":"acc-1","v":{…}}       a record by owner
 *   {"end":true,"counts":{…}}                 the copy is whole
 *
 * Older copies are the whole state as one JSON document; both are read.
 */

/** What the admin and the letter show: these are counted in every copy. */
export const COLLECTIONS = ['accounts', 'stations', 'sessions', 'transactions', 'operators', 'payments', 'leads'];
const IN_DOC = ['stations', 'operators', 'leads'];

/** Counts of a state held as one object (the old format). */
export const countsOf = data => Object.fromEntries(COLLECTIONS.map(k => [k, Array.isArray(data?.[k]) ? data[k].length : 0]));

/** The lines of a copy, as written: the server writes each of them through `line`. */
export const backupLines = {
  head: takenAt => JSON.stringify({ voli: 'backup', format: 2, takenAt }),
  doc: doc => JSON.stringify({ doc }),
  row: (name, key, json) => (TABLES[name].kind === 'list' ? `{"c":"${name}","v":${json}}` : `{"c":"${name}","k":${JSON.stringify(key)},"v":${json}}`),
  end: counts => JSON.stringify({ end: true, counts }),
};

/** The counts a copy is checked against: the small document's lists and every table. */
export function docCounts(doc) {
  return Object.fromEntries(IN_DOC.map(k => [k, Array.isArray(doc?.[k]) ? doc[k].length : 0]));
}

/** Encrypts for the trip off the server: salt, IV and tag travel with the data. */
export function seal(buf, secret) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(secret, salt, 32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([Buffer.from('VOLIBK1'), salt, iv, c.getAuthTag(), body]);
}

/** A sealed copy in pieces of at most `size` bytes, a letter each; read back joined in order. */
export function splitParts(buf, size) {
  const parts = [];
  for (let at = 0; at < buf.length; at += size) parts.push(buf.subarray(at, at + size));
  return parts.length ? parts : [buf];
}

export function unseal(buf, secret) {
  if (buf.subarray(0, 7).toString() !== 'VOLIBK1') throw new Error('Это не зашифрованная копия Voli');
  const salt = buf.subarray(7, 23);
  const iv = buf.subarray(23, 35);
  const tag = buf.subarray(35, 51);
  const d = crypto.createDecipheriv('aes-256-gcm', crypto.scryptSync(secret, salt, 32), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(buf.subarray(51)), d.final()]);
}

/**
 * A copy, read a line at a time, either format: `{ head }`, `{ doc }`, then
 * `{ c, k, v }` per record (k only for records by owner), then `{ end }`.
 * An old one-document copy comes out the same way.
 */
export async function* readCopy(gz) {
  const lines = readline.createInterface({ input: Readable.from([gz]).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let first = true;
  for await (const line of lines) {
    if (!line) continue;
    const item = JSON.parse(line);
    if (first) {
      first = false;
      if (item?.voli !== 'backup') {
        const { doc, sources } = splitDocument(item);
        yield { head: { format: 1 } };
        yield { doc };
        for (const [c, def] of Object.entries(TABLES)) {
          if (def.kind === 'list') for (const v of sources[c]) yield { c, v };
          else for (const [k, v] of Object.entries(sources[c])) yield { c, k, v };
        }
        yield { end: true };
        return;
      }
      yield { head: item };
      continue;
    }
    yield item;
  }
}

/** What a copy holds, and whether it is whole: the check after a copy is made, and the restore script's listing. */
export async function inspect(gz) {
  const counts = Object.fromEntries(Object.keys(TABLES).map(k => [k, 0]));
  let doc = null;
  let head = null;
  let whole = false;
  for await (const item of readCopy(gz)) {
    if (item.head) head = item.head;
    else if (item.doc) doc = item.doc;
    else if (item.end) whole = true;
    else if (item.c in counts) counts[item.c]++;
  }
  return { head, doc, __v: doc?.__v, whole, counts: { ...counts, ...docCounts(doc) } };
}

/** Unpacks a copy and says whether it holds what was put in: the check right after a copy is made. */
export async function verify(gz, expected) {
  const got = await inspect(gz);
  const missing = Object.entries(expected)
    .filter(([k, n]) => k !== '__v' && got.counts[k] !== n)
    .map(([k, n]) => `${k}: ${got.counts[k] ?? 0} из ${n}`);
  if (!got.whole) missing.push('копия обрывается');
  return { ok: missing.length === 0 && got.__v === expected.__v, counts: got.counts, missing };
}
