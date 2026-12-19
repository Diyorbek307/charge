/**
 * Puts a backup copy back as the live database.
 *
 *   node scripts/restore-backup.mjs <file> [--yes]
 *
 * <file> is a copy from the admin's "Состояние системы" page (.ndjson.gz, or
 * .json.gz from before 19.12.2026) or one from the backup mailbox (.voli,
 * encrypted; needs BACKUP_KEY set to the same key the server had; a big one
 * comes in parts, .voli.001, .002, …: give the first, the rest are read from
 * the same folder). The copy is
 * checked first and its contents shown; only with --yes is it written, to
 * DATABASE_URL when that is set, otherwise to the local journal in DATA_DIR,
 * all of it in place of what is there. Stop the server before writing: a
 * running server would save its own data over the restored one.
 */
import fs from 'node:fs';
import { unseal, inspect, readCopy, COLLECTIONS } from '../server/backupFormat.js';
import { openStore, rowFor, STORE_FORMAT, TABLES } from '../server/store.js';

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.log('Usage: node scripts/restore-backup.mjs <copy.ndjson.gz | copy.json.gz | copy.voli> [--yes]');
  process.exit(1);
}

// A big copy comes by mail in parts (copy.voli.001, .002, …): read together, in order.
function readParts(first) {
  const m = /^(.*)\.(\d{3})$/.exec(first);
  if (!m) return fs.readFileSync(first);
  const parts = [];
  for (let i = 1; ; i++) {
    const name = `${m[1]}.${String(i).padStart(3, '0')}`;
    if (!fs.existsSync(name)) break;
    parts.push(fs.readFileSync(name));
  }
  if (!parts.length) throw new Error(`No ${m[1]}.001 next to ${first}`);
  console.log(`${parts.length} part(s) joined.`);
  return Buffer.concat(parts);
}

let buf = readParts(file);
if (buf.subarray(0, 7).toString() === 'VOLIBK1') {
  if (!process.env.BACKUP_KEY) {
    console.error('This copy is encrypted: set BACKUP_KEY to the key the server used.');
    process.exit(1);
  }
  buf = unseal(buf, process.env.BACKUP_KEY);
}

const info = await inspect(buf);
console.log(`Schema version: ${info.__v}${info.head?.takenAt ? `, taken ${info.head.takenAt}` : ''}`);
for (const k of [...new Set([...COLLECTIONS, ...Object.keys(TABLES)])]) console.log(`  ${k.padEnd(13)} ${info.counts[k] ?? 0}`);
if (!info.whole || !info.doc) {
  console.error('\nThis copy is cut short (no end mark): it is not written.');
  process.exit(1);
}

if (flag !== '--yes') {
  console.log('\nNothing written. Run again with --yes to make this the live database (stop the server first).');
  process.exit(0);
}

// The rows in the copy's order: a list's position becomes its rid, as the server keeps them.
async function* rows() {
  const rid = {};
  const ord = {};
  for await (const item of readCopy(buf)) {
    if (!item.c || !TABLES[item.c]) continue;
    if (TABLES[item.c].kind === 'list') yield rowFor(item.c, (rid[item.c] = (rid[item.c] ?? 0) + 1), null, item.v);
    else yield rowFor(item.c, item.k, (ord[item.c] = (ord[item.c] ?? 0) + 1), item.v);
  }
}

const dir = process.env.DATA_DIR || new URL('../.data', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const store = openStore(process.env.DATABASE_URL || '', dir);
await store.replaceAll(JSON.stringify({ ...info.doc, __store: STORE_FORMAT }), rows());
store.retireLegacy?.();
await store.close();
console.log(`Written to ${store.describe()}.`);
process.exit(0);
