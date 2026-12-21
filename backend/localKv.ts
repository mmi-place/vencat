import type { DatabaseSync } from 'node:sqlite';

// Short-lived keys of a long-running server, in the SQLite file: the Redis commands the API uses
// (GET, SET with EX/NX, INCR, EXPIRE, DEL), with the same answers as Upstash. Caches, limits and locks
// thus survive a restart and keep working without any Redis.
type Value = string | number;
const ready = new WeakSet<DatabaseSync>();
let writes = 0;

function prepare(db: DatabaseSync) {
  if (!ready.has(db)) {
    db.exec('CREATE TABLE IF NOT EXISTS vencat_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER) WITHOUT ROWID');
    ready.add(db);
  }
  return db;
}
const live = (db: DatabaseSync, key: string, now: number) => db.prepare('SELECT value, expires_at FROM vencat_kv WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)').get(key, now) as { value: string; expires_at: number | null } | undefined;

/** Removes the expired keys (also done now and then by the writes). */
export function purgeExpired(db: DatabaseSync, now = Date.now()) {
  return Number(prepare(db).prepare('DELETE FROM vencat_kv WHERE expires_at IS NOT NULL AND expires_at <= ?').run(now).changes);
}

export function localCommand(db: DatabaseSync, command: Value[], now = Date.now()): unknown {
  prepare(db);
  const [name, key, ...rest] = command;
  if (typeof key !== 'string') throw new Error('Commande invalide');
  switch (String(name).toUpperCase()) {
    case 'GET': return live(db, key, now)?.value ?? null;
    case 'SET': {
      let seconds: number | undefined, onlyIfMissing = false;
      for (let index = 1; index < rest.length; index++) {
        const option = String(rest[index]).toUpperCase();
        if (option === 'NX') onlyIfMissing = true;
        else if (option === 'EX') seconds = Number(rest[++index]);
        else throw new Error(`Option SET non prise en charge : ${option}`);
      }
      if (onlyIfMissing && live(db, key, now)) return null;
      const expires = seconds !== undefined && Number.isFinite(seconds) ? now + seconds * 1000 : null;
      db.prepare('INSERT INTO vencat_kv (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at').run(key, String(rest[0]), expires);
      if (++writes % 500 === 0) purgeExpired(db, now);
      return 'OK';
    }
    case 'INCR': {
      const current = live(db, key, now);
      const value = (current ? Number(current.value) : 0) + 1;
      if (!Number.isInteger(value)) throw new Error('La valeur n’est pas un entier');
      db.prepare('INSERT INTO vencat_kv (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at').run(key, String(value), current?.expires_at ?? null);
      return value;
    }
    case 'EXPIRE': {
      if (!live(db, key, now)) return 0;
      db.prepare('UPDATE vencat_kv SET expires_at = ? WHERE key = ?').run(now + Number(rest[0]) * 1000, key);
      return 1;
    }
    case 'DEL': return Number(db.prepare('DELETE FROM vencat_kv WHERE key IN (SELECT value FROM json_each(?))').run(JSON.stringify([key, ...rest.map(String)])).changes);
    default: throw new Error(`Commande non prise en charge : ${String(name)}`);
  }
}
