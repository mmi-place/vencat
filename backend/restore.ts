import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeSqlite, openSqlite } from './sqlite.js';
import { SqliteStore } from './travaux/store.js';
import { localCommand } from './localKv.js';

// Restores a backup into the SQLite file (SQLITE_FILE), container stopped:
//   node dist-server/restore.mjs <folder> [--force]
// <folder>/neon/vencat_docs.json and vencat_planning.json: rows { col, id, data (JSON text), updated_at } exported from Postgres;
// <folder>/redis_upstash.json (optional): { exportedAt, keys: { key: { type, ttl, value } } } exported from Upstash.
// Documents are written as they are (same JSON text, same updated_at). Expired Redis keys are skipped.
interface Row { col: string; id: string; data: string; updated_at: string }
interface RedisDump { exportedAt: string; keys: Record<string, { type: string; ttl: number; value: unknown }> }

const [folder, ...flags] = process.argv.slice(2);
const file = process.env.SQLITE_FILE;
if (!folder || !file) { console.error('Usage : SQLITE_FILE=<fichier> node restore.mjs <dossier de sauvegarde> [--force]'); process.exit(2); }
const force = flags.includes('--force');
const db = openSqlite(file);

for (const table of ['vencat_docs', 'vencat_planning']) {
  const source = join(folder, 'neon', `${table}.json`);
  if (!existsSync(source)) { console.log(`${table} : pas d'export, ignoré`); continue; }
  const rows = JSON.parse(readFileSync(source, 'utf8')) as Row[];
  new SqliteStore(file, table);
  const existing = Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  if (existing && !force) { console.error(`${table} contient déjà ${existing} ligne(s) : relancer avec --force pour remplacer.`); process.exit(1); }
  const insert = db.prepare(`INSERT INTO ${table} (col, id, data, updated_at) VALUES (?, ?, ?, ?)`);
  db.exec('BEGIN');
  try {
    db.exec(`DELETE FROM ${table}`);
    for (const row of rows) { JSON.parse(row.data); insert.run(row.col, row.id, row.data, row.updated_at); }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  const count = Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  if (count !== rows.length) throw new Error(`${table} : ${count} ligne(s) écrite(s) pour ${rows.length} exportée(s)`);
  console.log(`${table} : ${count} ligne(s) restaurée(s)`);
}

const redisFile = join(folder, 'redis_upstash.json');
if (existsSync(redisFile)) {
  const dump = JSON.parse(readFileSync(redisFile, 'utf8')) as RedisDump;
  const exportedAt = Date.parse(dump.exportedAt), now = Date.now();
  let restored = 0, expired = 0, skipped = 0;
  db.exec('BEGIN');
  try {
    for (const [key, entry] of Object.entries(dump.keys)) {
      if (entry.type !== 'string') { skipped++; continue; }
      const value = typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value);
      if (entry.ttl > 0) {
        const left = Math.floor((exportedAt + entry.ttl * 1000 - now) / 1000);
        if (left <= 0) { expired++; continue; }
        localCommand(db, ['SET', key, value, 'EX', left], now);
      } else localCommand(db, ['SET', key, value], now);
      restored++;
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  console.log(`clés Redis : ${restored} restaurée(s), ${expired} déjà expirée(s), ${skipped} d'un autre type ignorée(s) (restent dans la sauvegarde)`);
}
closeSqlite();
