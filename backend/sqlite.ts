import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

// SQLite file of a long-running server (Docker): documents of the Travaux section, timetable data
// and the short-lived keys (caches, limits, locks) that Redis holds on Vercel. Set SQLITE_FILE to use it.
const opened = new Map<string, DatabaseSync>();

export const sqlitePath = () => process.env.SQLITE_FILE || undefined;

/** Opens (once) the database file, in WAL mode: reads are never blocked by a write. */
export function openSqlite(file: string): DatabaseSync {
  const existing = opened.get(file);
  if (existing) return existing;
  // Loaded on demand: the Vercel functions never load the module.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  opened.set(file, db);
  return db;
}

/** Closes every open database (end of the process): the WAL file is folded back into the main file. */
export function closeSqlite() {
  for (const db of opened.values()) { try { db.close(); } catch { /* already closed */ } }
  opened.clear();
}

/** Consistent copy of the database into `folder` (one file per day), keeping the `keep` most recent copies. */
export function backupSqlite(file: string, folder: string, keep = 14, now = new Date()) {
  mkdirSync(folder, { recursive: true });
  const target = join(folder, `vencat-${now.toISOString().slice(0, 10)}.db`);
  rmSync(target, { force: true });
  openSqlite(file).prepare('VACUUM INTO ?').run(target);
  const copies = readdirSync(folder).filter(name => /^vencat-\d{4}-\d{2}-\d{2}\.db$/.test(name)).sort();
  for (const old of copies.slice(0, Math.max(0, copies.length - keep))) rmSync(join(folder, old), { force: true });
  return target;
}
