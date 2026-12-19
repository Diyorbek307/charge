import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { db } from './db.js';
import { api, requireAuth, emit } from './api.js';
import { alertTeam } from './alerts.js';
import { seal, verify, backupLines, docCounts, splitParts } from './backupFormat.js';
import { TABLES } from './store.js';

/**
 * A copy of the whole database every night, checked as soon as it is made.
 *
 * Between 03:00 and 06:00 Tashkent time the server writes the database out as
 * gzipped lines, one record per line (server/backupFormat.js), from one
 * consistent moment of the tables; unpacks the copy again and counts it
 * against what was written; and keeps the last 14 copies next to the
 * database: in their own table on Postgres, in DATA_DIR/backups on disk.
 * The copy taken before the move into tables (voli-before-tables-…) is kept
 * apart from the 14.
 *
 * Off-site: with BACKUP_KEY set and mail configured, the copy is encrypted
 * (AES-256-GCM, the key derived from BACKUP_KEY) and mailed to BACKUP_EMAIL
 * (by default info@), in several letters (.voli.001, .002, …) when it is
 * bigger than a mailbox takes. Without the key nothing leaves the server: the copy
 * holds drivers' phones and names. scripts/restore-backup.mjs puts a copy
 * back.
 *
 * A failure at any step reaches the team (server/alerts.js).
 */

const KEEP = 14;
// The largest attachment in one letter, before base64 (which adds a third).
const PART_BYTES = () => Math.max(1, Number(process.env.BACKUP_MAIL_PART_MB) || 18) * 1024 * 1024;

let running = null;

/** Takes one copy now. Resolves to its record; a failure is alerted and thrown. */
export function takeBackup(by = 'расписание') {
  if (running) return running;
  running = (async () => {
    const takenAt = new Date().toISOString();
    const name = `voli-${takenAt.slice(0, 19).replace(/[:T]/g, '-')}.ndjson.gz`;
    try {
      const { gz, counts, __v } = await writeCopy(takenAt);
      const check = await verify(gz, { ...counts, __v });
      if (!check.ok) throw new Error(`копия не совпала с базой (${check.missing.join(', ') || 'другая версия схемы'})`);
      driftCheck(counts);
      const meta = {
        name,
        takenAt,
        by,
        bytes: gz.length,
        sha256: crypto.createHash('sha256').update(gz).digest('hex'),
        counts: check.counts,
        verified: true,
        offsite: null,
      };

      // Off the server, encrypted, when there is a key to encrypt with.
      const secret = process.env.BACKUP_KEY || '';
      if (secret) {
        const { mailConfigured, mailbox, sendBackupLetter } = await import('./mail.js');
        if (mailConfigured()) {
          const to = process.env.BACKUP_EMAIL || mailbox('info');
          try {
            // A mailbox takes letters of 20–30 MB: a bigger copy goes in parts, one letter each.
            const sealed = seal(gz, secret);
            const parts = splitParts(sealed, PART_BYTES());
            const file = name.replace('.ndjson.gz', '.voli');
            for (let i = 0; i < parts.length; i++) {
              const many = parts.length > 1;
              const subject = `Резервная копия ${takenAt.slice(0, 10)}${many ? ` · часть ${i + 1} из ${parts.length}` : ''}`;
              const howTo = many ? 'Сохраните все части в одну папку: node scripts/restore-backup.mjs <файл>.001 (нужен BACKUP_KEY)' : 'node scripts/restore-backup.mjs <файл> (нужен BACKUP_KEY)';
              await sendBackupLetter(to, subject, [['Размер', `${Math.round(sealed.length / 1024)} КБ`], ['Водителей и сотрудников', String(check.counts.accounts)], ['Зарядок', String(check.counts.sessions)], ['Как открыть', howTo]], many ? `${file}.${String(i + 1).padStart(3, '0')}` : file, parts[i]);
            }
            meta.offsite = { to, at: new Date().toISOString(), parts: parts.length };
          } catch (err) {
            void alertTeam('backup-mail', 'Резервная копия не ушла на почту', [['Ошибка', String(err.message).slice(0, 200)], ['Копия', 'сохранена на сервере']]);
          }
        }
      }

      await db.store.saveBackup(name, gz, meta);
      await db.store.pruneBackups(KEEP);
      return meta;
    } catch (err) {
      void alertTeam('backup', 'Резервная копия базы не сделана', [['Ошибка', String(err.message).slice(0, 200)]]);
      throw err;
    } finally {
      running = null;
    }
  })();
  return running;
}

/**
 * The copy, gzipped as it is written: never the whole database as one string
 * (a million drivers are more than a string may hold). Counted on the way.
 */
async function writeCopy(takenAt) {
  const zip = zlib.createGzip({ level: 6 });
  const parts = [];
  zip.on('data', b => parts.push(b));
  const done = new Promise((resolve, reject) => {
    zip.on('end', resolve);
    zip.on('error', reject);
  });
  const put = line => (zip.write(`${line}\n`) ? null : new Promise(r => zip.once('drain', r)));
  const counts = Object.fromEntries(Object.keys(TABLES).map(k => [k, 0]));
  let __v;
  await put(backupLines.head(takenAt));
  await db.exportTo(async item => {
    if (item.doc) {
      __v = item.doc.__v;
      Object.assign(counts, docCounts(item.doc));
      await put(backupLines.doc(item.doc));
    } else {
      counts[item.name]++;
      const wait = put(backupLines.row(item.name, item.key, item.json));
      if (wait) await wait;
    }
  });
  await put(backupLines.end(counts));
  zip.end();
  await done;
  return { gz: Buffer.concat(parts), counts, __v };
}

/**
 * The copy is read from the database, the app works from memory: the two
 * should hold the same records. A table far apart means saves are being lost.
 */
function driftCheck(counts) {
  const live = db.counts();
  const off = Object.entries(live).filter(([k, n]) => Math.abs((counts[k] ?? 0) - n) > Math.max(5, n * 0.001));
  if (off.length) void alertTeam('backup-drift', 'База и память сервера расходятся', off.map(([k, n]) => [k, `в базе ${counts[k] ?? 0}, в памяти ${n}`]));
}

const tashkentHour = () => new Date(Date.now() + 5 * 3600_000).getUTCHours();

/** Checks every quarter of an hour; the night copy is taken once a day. */
export function startBackups() {
  if (process.env.BACKUPS === 'off') return;
  const due = async () => {
    try {
      const last = (await db.store.listBackups())[0];
      const age = last ? Date.now() - Date.parse(last.takenAt) : Infinity;
      // The night window, or a day and a half without any copy (the server slept through the night).
      if ((tashkentHour() >= 3 && tashkentHour() < 6 && age > 20 * 3600_000) || age > 36 * 3600_000) await takeBackup();
    } catch {
      /* alerted inside */
    }
  };
  setTimeout(due, 2 * 60_000).unref();
  setInterval(due, 15 * 60_000).unref();
}

// ── The admin's view ──

api.get('/admin/backups', requireAuth('admin'), async (_req, res) => {
  res.json({ backups: await db.store.listBackups(), offsite: Boolean(process.env.BACKUP_KEY), keep: KEEP });
});

api.post('/admin/backups', requireAuth('admin'), async (req, res) => {
  try {
    const meta = await takeBackup(req.account.name);
    emit({ type: 'system.backup', portal: 'admin', actor: req.account.name, message: `Резервная копия базы: ${meta.name}` });
    res.status(201).json({ backup: meta });
  } catch (err) {
    res.status(500).json({ error: `Копия не сделана: ${err.message}` });
  }
});

api.get('/admin/backups/:name', requireAuth('admin'), async (req, res) => {
  const gz = await db.store.readBackup(String(req.params.name));
  if (!gz) return res.status(404).json({ error: 'Копия не найдена' });
  emit({ type: 'system.backup.download', portal: 'admin', actor: req.account.name, message: `Скачана резервная копия ${req.params.name}` });
  res.set({ 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${String(req.params.name).replace(/[^\w.-]/g, '')}"` });
  res.send(gz);
});
