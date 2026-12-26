import { detectAll } from './changes.js';
import { archiveDue } from './backup.js';
import { PREFETCH_HOURS, parisClock, prefetchAll, prefetchGroups } from './prefetch.js';
import { housekeeping } from './travaux/housekeeping.js';
import { purgeExpired } from './localKv.js';
import { backupSqlite, openSqlite, sqlitePath } from './sqlite.js';

// Scheduled work of a long-running server (Docker), checked every minute in Paris time (daylight saving included):
// - 02:00 and 14:00: one-month search of every group, then change detection (as on Vercel);
// - every MONITOR_INTERVAL_MINUTES (30) from MONITOR_FROM (7) to MONITOR_TO (20) h, on MONITOR_DAYS (Monday to Saturday):
//   change detection of every group (current and next week, read fresh from CELCAT);
// - after each of these passes: the year copy of the groups that have none from the last 20 hours (served when CELCAT is down);
// - 05:00: cleaning of the Travaux data and of the expired keys; 03:30: copy of the SQLite file.
export interface ScheduleConfig { interval: number; from: number; to: number; days: number[]; backupDir?: string; backupKeep: number }

const integer = (value: string | undefined, fallback: number, min: number, max: number) => {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
};
export function scheduleConfig(env = process.env): ScheduleConfig {
  const days = (env.MONITOR_DAYS ?? '1-6').match(/^([0-6])-([0-6])$/);
  return {
    interval: integer(env.MONITOR_INTERVAL_MINUTES, 30, 0, 720),
    from: integer(env.MONITOR_FROM, 7, 0, 23),
    to: integer(env.MONITOR_TO, 20, 0, 23),
    days: days ? Array.from({ length: Number(days[2]) - Number(days[1]) + 1 }, (_, index) => Number(days[1]) + index) : [1, 2, 3, 4, 5, 6],
    backupDir: env.BACKUP_DIR || undefined,
    backupKeep: integer(env.BACKUP_KEEP, 14, 1, 365),
  };
}

export type Task = 'prefetch' | 'detect' | 'housekeeping' | 'backup';
/** Tasks due at a Paris minute (day of the week: 0 = Sunday). */
export function dueTasks(clock: { hour: number; minute: number; weekday: number }, config: ScheduleConfig): Task[] {
  const tasks: Task[] = [];
  const { hour, minute, weekday } = clock;
  if (minute === 0 && PREFETCH_HOURS.includes(hour)) tasks.push('prefetch');
  else if (config.interval > 0 && config.days.includes(weekday) && hour >= config.from && hour <= config.to && (hour * 60 + minute) % config.interval === 0) tasks.push('detect');
  if (hour === 5 && minute === 0) tasks.push('housekeeping');
  if (hour === 3 && minute === 30 && config.backupDir) tasks.push('backup');
  return tasks;
}

export function startScheduler(log: (message: string) => void = console.log, config = scheduleConfig()) {
  let lastMinute = '', celcatBusy = false;
  const seconds = (started: number) => Math.round((Date.now() - started) / 1000);
  // CELCAT work never overlaps: a pass still running makes the next one wait for its turn.
  const celcat = async (task: 'prefetch' | 'detect') => {
    if (celcatBusy) return log(`[${task === 'prefetch' ? 'préchargement' : 'changements'}] passage précédent encore en cours, ignoré`);
    celcatBusy = true;
    try {
      if (task === 'prefetch') await prefetchAll(0, Infinity, log);
      const result = await detectAll(prefetchGroups(), Infinity);
      log(`[changements] ${result.groups} groupes, ${result.changes} changement(s) en ${Math.round(result.ms / 1000)} s${result.failed.length === result.groups ? ', CELCAT ne répond pas : les copies sont servies' : result.failed.length ? `, échecs : ${result.failed.join(', ')}` : ''}`);
      if (result.failed.length === result.groups) return;
      const copies = await archiveDue(prefetchGroups());
      if (copies.due) log(`[copies] année de ${copies.done} groupe(s) sur ${copies.due} à renouveler, en ${Math.round(copies.ms / 1000)} s${copies.stopped ? ', arrêt : CELCAT ne répond plus' : ''}`);
    } catch (error) { log(`[changements] ${error instanceof Error ? error.message : error}`); }
    finally { celcatBusy = false; }
  };
  const run = async (task: Task) => {
    const started = Date.now();
    try {
      if (task === 'prefetch' || task === 'detect') return await celcat(task);
      if (task === 'housekeeping') {
        const cleaned = await housekeeping();
        const file = sqlitePath();
        const expired = file ? purgeExpired(openSqlite(file)) : 0;
        return log(`[nettoyage] ${JSON.stringify(cleaned)}, ${expired} clé(s) expirée(s), ${seconds(started)} s`);
      }
      const file = sqlitePath();
      if (file && config.backupDir) log(`[sauvegarde] ${backupSqlite(file, config.backupDir, config.backupKeep)} en ${seconds(started)} s`);
    } catch (error) { log(`[${task}] ${error instanceof Error ? error.message : error}`); }
  };
  const tick = () => {
    const clock = parisClock();
    const key = `${clock.day} ${clock.hour}:${clock.minute}`;
    if (key === lastMinute) return;
    lastMinute = key;
    const weekday = new Date(`${clock.day}T12:00:00Z`).getUTCDay();
    for (const task of dueTasks({ ...clock, weekday }, config)) void run(task);
  };
  log(`[planification] changements toutes les ${config.interval} min de ${config.from} h à ${config.to} h (jours ${config.days.join(',')}), recherche à ${PREFETCH_HOURS.map(hour => `${hour} h`).join(' et ')}, nettoyage à 5 h${config.backupDir ? ', sauvegarde à 3 h 30' : ''}`);
  // Checked every 20 s so that no minute is skipped when the timer drifts.
  const timer = setInterval(tick, 20_000);
  tick();
  return () => clearInterval(timer);
}
