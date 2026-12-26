import { planningStore } from './travaux/store.js';
import { configured, redis } from './storage.js';
import { addDay, campusDate, courseKey, mondayOf } from '../shared/calendar.js';
import { coursesInWindow, searchWindow } from '../shared/search.js';
import { hydrateCourse, repairCourseText, type CourseDTO } from '../shared/courses.js';
import type { Snapshot } from '../shared/changes.js';

// Our own copies of CELCAT, served when it is down:
// - the reference weeks of the change detection (`baselines`: current and next week every 30 min, any week when visited);
// - one copy of the whole school year per group (`archives`), renewed about once a day.
// Each week comes from the most recent copy that covers it. A week without any copy is never shown as empty.
export interface Archive { groupId: string; start: string; end: string; fetchedAt: string; courses: CourseDTO[]; suspectAt?: string }
type Dataset = Omit<Archive, 'suspectAt'>;

// After a failure, CELCAT is left alone for a while when a copy can answer: visitors do not wait for a timeout each time.
const PAUSE_MS = 45_000;
let pausedUntil = 0;
export const celcatPaused = () => Date.now() < pausedUntil;
export function reportCelcat(up: boolean) { pausedUntil = up ? 0 : Date.now() + PAUSE_MS; }

const yearOf = (day = campusDate(new Date())) => searchWindow('year', day);
/** Year search still in the short-lived cache: also a copy of the year, for a group not archived yet. */
async function cachedYear(groupId: string, day: string): Promise<Dataset | undefined> {
  if (!configured()) return undefined;
  const { start, end } = yearOf(day);
  try {
    const raw = await redis<string | null>('GET', `vencat:search:${groupId}:${start}:${end}`);
    const dataset = raw ? JSON.parse(raw) as Dataset : undefined;
    return dataset?.groupId === groupId && Array.isArray(dataset.courses) && dataset.courses.every(course => course.source !== 'ical') ? dataset : undefined;
  } catch { return undefined; }
}

/** Timetable rebuilt from the copies, only when every week of the range is covered. */
export async function backupSnapshot(groupId: string, start: string, end: string): Promise<Snapshot | undefined> {
  const weeks: string[] = [];
  for (let week = mondayOf(start); week <= end; week = addDay(week, 7)) weeks.push(week);
  const [baselines, archive, cached] = await Promise.all([
    planningStore().getMany<{ snapshot: Snapshot }>('baselines', weeks.map(week => `${groupId}:${week}`)),
    planningStore().get<Archive>('archives', groupId),
    cachedYear(groupId, start),
  ]);
  const byWeek = new Map(baselines.map(({ snapshot }) => [snapshot.start, snapshot]));
  const years = [archive, cached].filter((item): item is Dataset => !!item);
  const courses = new Map<string, CourseDTO>();
  let fetchedAt: string | undefined;
  for (const week of weeks) {
    // Only the requested days have to be covered (a school year does not start on a Monday).
    const from = week < start ? start : week, to = addDay(week, 6) > end ? end : addDay(week, 6);
    const copy = [byWeek.get(week), ...years].filter(item => item && item.start <= from && item.end >= to).sort((a, b) => b!.fetchedAt.localeCompare(a!.fetchedAt))[0];
    if (!copy) return undefined;
    for (const course of coursesInWindow(copy.courses, from, to)) courses.set(courseKey(course), course);
    // The date shown is that of the oldest copy used.
    if (!fetchedAt || copy.fetchedAt < fetchedAt) fetchedAt = copy.fetchedAt;
  }
  return { version: 1, groupId, start, end, source: 'post', fetchedAt: fetchedAt!, backup: true, courses: [...courses.values()].map(course => { hydrateCourse(course); return repairCourseText(course); }).sort((a, b) => a.start.localeCompare(b.start)) };
}

/** Keeps a year just read from CELCAT. A year that suddenly loses half of its courses is only believed when read twice. */
export async function saveArchive(dataset: Dataset) {
  const { start, end } = yearOf();
  if (dataset.start !== start || dataset.end !== end || dataset.courses.some(course => course.source === 'ical')) return false;
  const old = await planningStore().get<Archive>('archives', dataset.groupId);
  if (old?.start === start && !old.suspectAt && dataset.courses.length < old.courses.length / 2) {
    await planningStore().put<Archive>('archives', dataset.groupId, { ...old, suspectAt: dataset.fetchedAt });
    return false;
  }
  const { groupId, fetchedAt, courses } = dataset;
  await planningStore().put<Archive>('archives', groupId, { groupId, start, end, fetchedAt, courses });
  return true;
}

export const ARCHIVE_MAX_AGE_MS = 20 * 3600_000;
/** Renews the year copies that are missing or older than a day. Stops at once when CELCAT does not answer. */
export async function archiveDue(groups: string[], maxAge = ARCHIVE_MAX_AGE_MS) {
  const { searchDataset } = await import('./search.js');
  const started = Date.now(), today = campusDate(new Date()), { start } = yearOf(today);
  let done = 0, due = 0, stopped = false;
  for (const groupId of groups) {
    const archive = await planningStore().get<Archive>('archives', groupId);
    if (archive?.start === start && !archive.suspectAt && Date.now() - Date.parse(archive.fetchedAt) < maxAge) continue;
    due++;
    if (stopped) continue;
    // The year search of the group is renewed by the same read; saveArchive is called there.
    try { if ((await searchDataset(groupId, 'year', today, undefined, true)).backup) stopped = true; else done++; }
    catch { stopped = true; }
  }
  return { due, done, stopped, ms: Date.now() - started };
}
