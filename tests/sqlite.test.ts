import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../backend/travaux/store.js';
import { localCommand, purgeExpired } from '../backend/localKv.js';
import { backupSqlite, closeSqlite, openSqlite } from '../backend/sqlite.js';
import { dueTasks, scheduleConfig } from '../backend/scheduler.js';

test('SqliteStore keeps the Postgres behaviour of the document store', async () => {
  const store = new SqliteStore(':memory:', 'store_test');
  await store.put('users', 'a1', { id: 'a1', email: 'lea@uvsq.fr', admin: true, age: 20, at: '2026-01-01' });
  await store.put('users', 'A2', { id: 'A2', email: 'tom@uvsq.fr', admin: false, at: '2026-03-01' });
  await store.put('users', 'b%_', { id: 'b%_', email: 'x@uvsq.fr', at: '2025-12-01' });
  await store.put('works', 'a1', { id: 'w' });
  assert.deepEqual(await store.get('users', 'a1'), { id: 'a1', email: 'lea@uvsq.fr', admin: true, age: 20, at: '2026-01-01' });
  assert.equal(await store.get('users', 'missing'), undefined);
  // Prefix: exact and case-sensitive, wildcards taken literally.
  assert.deepEqual((await store.list<{ id: string }>('users', 'a')).map(doc => doc.id), ['a1']);
  assert.deepEqual((await store.list<{ id: string }>('users', 'b%')).map(doc => doc.id), ['b%_']);
  assert.equal((await store.list('users')).length, 3);
  // Field values compared as text, like data->>'field'.
  assert.deepEqual((await store.find<{ id: string }>('users', 'email', 'tom@uvsq.fr')).map(doc => doc.id), ['A2']);
  assert.deepEqual((await store.find<{ id: string }>('users', 'admin', 'true')).map(doc => doc.id), ['a1']);
  assert.deepEqual((await store.find<{ id: string }>('users', 'age', '20')).map(doc => doc.id), ['a1']);
  await assert.rejects(store.find('users', "x' OR 1=1 --", 'a'));
  assert.deepEqual((await store.getMany<{ id: string }>('users', ['A2', 'a1', 'nope'])).map(doc => doc.id).sort(), ['A2', 'a1']);
  assert.deepEqual(await store.getMany('users', []), []);
  // Update replaces the document; purge removes the older ones.
  await store.put('users', 'a1', { id: 'a1', at: '2026-02-01' });
  assert.deepEqual(await store.get('users', 'a1'), { id: 'a1', at: '2026-02-01' });
  assert.equal(await store.purge('users', 'at', '2026-02-15'), 2);
  assert.deepEqual((await store.list<{ id: string }>('users')).map(doc => doc.id), ['A2']);
  await store.delete('users', 'A2');
  assert.equal((await store.list('users')).length, 0);
  assert.equal((await store.list('works')).length, 1);
});

test('local keys answer the Redis commands of the API, expiry included', () => {
  const db = openSqlite(':memory:'), now = 1_000_000;
  assert.equal(localCommand(db, ['GET', 'k'], now), null);
  assert.equal(localCommand(db, ['SET', 'k', 'v', 'EX', 10], now), 'OK');
  assert.equal(localCommand(db, ['GET', 'k'], now + 9_000), 'v');
  assert.equal(localCommand(db, ['GET', 'k'], now + 10_000), null);
  // NX: only when missing (an expired key counts as missing).
  assert.equal(localCommand(db, ['SET', 'lock', '1', 'NX', 'EX', 600], now), 'OK');
  assert.equal(localCommand(db, ['SET', 'lock', '1', 'NX', 'EX', 600], now + 1), null);
  assert.equal(localCommand(db, ['SET', 'lock', '1', 'NX', 'EX', 600], now + 600_000), 'OK');
  // INCR keeps the expiry set by EXPIRE.
  assert.equal(localCommand(db, ['INCR', 'n'], now), 1);
  assert.equal(localCommand(db, ['EXPIRE', 'n', 600], now), 1);
  assert.equal(localCommand(db, ['INCR', 'n'], now + 1), 2);
  assert.equal(localCommand(db, ['INCR', 'n'], now + 600_000), 1);
  assert.equal(localCommand(db, ['EXPIRE', 'none', 5], now), 0);
  assert.equal(localCommand(db, ['DEL', 'n', 'lock'], now + 600_000), 2);
  assert.throws(() => localCommand(db, ['HGET', 'k'], now));
  localCommand(db, ['SET', 'old', 'x', 'EX', 1], now);
  assert.ok(purgeExpired(db, now + 5_000) >= 1);
});

test('the daily copy of the SQLite file keeps the most recent ones', () => {
  const folder = mkdtempSync(join(tmpdir(), 'vencat-backup-'));
  try {
    const file = join(folder, 'vencat.db');
    const store = new SqliteStore(file, 'vencat_docs');
    void store.put('users', 'a', { id: 'a' });
    for (const day of ['2026-01-01', '2026-01-02', '2026-01-03']) backupSqlite(file, join(folder, 'backups'), 2, new Date(`${day}T03:30:00Z`));
    assert.deepEqual(readdirSync(join(folder, 'backups')).sort(), ['vencat-2026-01-02.db', 'vencat-2026-01-03.db']);
  } finally { closeSqlite(); rmSync(folder, { recursive: true, force: true }); }
});

test('the scheduler checks changes often in the day and keeps the nightly work', () => {
  const config = scheduleConfig({});
  assert.deepEqual([config.interval, config.from, config.to, config.days], [30, 7, 20, [1, 2, 3, 4, 5, 6]]);
  const at = (hour: number, minute: number, weekday = 2) => dueTasks({ hour, minute, weekday }, config);
  assert.deepEqual(at(9, 30), ['detect']);
  assert.deepEqual(at(9, 15), []);
  assert.deepEqual(at(14, 0), ['prefetch']);
  assert.deepEqual(at(2, 0), ['prefetch']);
  assert.deepEqual(at(5, 0), ['housekeeping']);
  assert.deepEqual(at(3, 30), []);
  assert.deepEqual(dueTasks({ hour: 3, minute: 30, weekday: 2 }, { ...config, backupDir: '/data/backups' }), ['backup']);
  assert.deepEqual(at(21, 0), []);
  assert.deepEqual(at(10, 0, 0), []);
  assert.deepEqual(dueTasks({ hour: 10, minute: 0, weekday: 2 }, scheduleConfig({ MONITOR_INTERVAL_MINUTES: '0' })), []);
  assert.deepEqual(scheduleConfig({ MONITOR_INTERVAL_MINUTES: '15', MONITOR_DAYS: '1-5' }).days, [1, 2, 3, 4, 5]);
});
