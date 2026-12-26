import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import app from '../backend/app.js';
import { archiveDue, backupSnapshot, reportCelcat, saveArchive } from '../backend/backup.js';
import { detectAll } from '../backend/changes.js';
import { prefetchMonth } from '../backend/prefetch.js';
import { planningStore, useMemoryStore } from '../backend/travaux/store.js';
import { addDay, campusDate, mondayOf } from '../shared/calendar.js';
import { searchWindow } from '../shared/search.js';
import type { CourseDTO } from '../shared/courses.js';
import type { Snapshot } from '../shared/changes.js';

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Missing test server');
const base = `http://127.0.0.1:${address.port}/api`;
const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; server.close(); });

const today = campusDate(new Date()), year = searchWindow('year', today);
// A week in the middle of the school year, whatever the day the tests run.
const week = mondayOf(addDay(year.start, 100));
const course = (day: string, uid = 'c-' + day): CourseDTO => ({ uid, type: 'TD', summary: 'Web', start: `${day}T08:00:00.000Z`, end: `${day}T10:00:00.000Z`, teachers: ['Jean Dupont'], location: 'E57', rooms: ['E57'], module: 'R 1.12', source: 'post' });
const event = (body: URLSearchParams) => ({ id: 'live-' + body.get('start'), start: body.get('start') + 'T08:00:00', end: body.get('start') + 'T10:00:00', allDay: false, description: 'Jean Dupont\r\n<br />MMI1-A1\r\n<br />E57 - VEL\r\n<br />R101 - Web [MM1R01]', eventCategory: 'Travaux Dirigés (TD)', modules: ['MM1R01'], sites: ['VEL'] });
let calls = 0;
function celcat(answer: 'down' | 'live') {
  calls = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith('http://127.0.0.1:')) return originalFetch(input, init);
    calls++;
    if (answer === 'down') throw new TypeError('fetch failed');
    return Response.json([event(new URLSearchParams(String(init?.body)))]);
  };
}
const keepWeek = (groupId: string, start: string, courses: CourseDTO[], fetchedAt: string) => planningStore().put('baselines', `${groupId}:${start}`, { snapshot: { version: 1, groupId, start, end: addDay(start, 6), source: 'post', fetchedAt, courses } satisfies Snapshot });
const read = (groupId: string, start: string) => fetch(`${base}/edt/${groupId}?start=${start}&end=${addDay(start, 6)}&format=snapshot`);
beforeEach(() => { useMemoryStore(); reportCelcat(true); });

test('CELCAT down: the kept week is served, dated, marked as a copy and never cached', async () => {
  const id = 'G1-QJ2DMFYC5987';
  await keepWeek(id, week, [course(week)], '2026-12-26T09:19:00.000Z');
  celcat('down');
  const response = await read(id, week);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const snapshot = await response.json() as Snapshot;
  assert.equal(snapshot.backup, true); assert.equal(snapshot.fetchedAt, '2026-12-26T09:19:00.000Z');
  assert.deepEqual(snapshot.courses.map(item => item.uid), ['c-' + week]);
  assert.equal(calls, 1);
  assert.equal((await read(id, week)).status, 200);
  assert.equal(calls, 1, 'CELCAT is left alone for a while: visitors do not wait for it each time');
});

test('a week never read is reported as an outage, not shown as an empty week', async () => {
  const id = 'G1-PW2GUKMM5988';
  await keepWeek(id, week, [course(week)], '2026-12-26T09:19:00.000Z');
  celcat('down');
  const response = await read(id, addDay(week, 7));
  assert.equal(response.status, 503);
  assert.equal((await response.json() as { code: string }).code, 'celcat-down');
});

test('the most recent copy wins for each week, between the kept weeks and the year', async () => {
  const id = 'G1-HN2CHYNX5990', next = addDay(week, 7);
  await saveArchive({ groupId: id, start: year.start, end: year.end, fetchedAt: '2026-12-20T02:00:00.000Z', courses: [course(week, 'old'), course(next, 'year')] });
  await keepWeek(id, week, [course(week, 'recent')], '2026-12-26T09:00:00.000Z');
  const copy = await backupSnapshot(id, week, addDay(next, 6));
  assert.deepEqual(copy!.courses.map(item => item.uid), ['recent', 'year']);
  assert.equal(copy!.fetchedAt, '2026-12-20T02:00:00.000Z', 'dated by its oldest part');
  assert.ok(await backupSnapshot(id, year.start, year.end), 'the whole year is covered, for the search');
  assert.equal(await backupSnapshot(id, addDay(year.end, 7), addDay(year.end, 13)), undefined);
});

test('the live timetable comes back on its own, and copies never reach the history or the caches', async () => {
  const id = 'G1-QW2SJTJH5991', monday = mondayOf(today);
  await keepWeek(id, monday, [course(monday, 'kept')], '2026-01-01T00:00:00.000Z');
  celcat('down');
  assert.deepEqual((await (await read(id, monday)).json() as Snapshot).courses.map(item => item.uid), ['kept']);
  const pass = await detectAll([id]);
  assert.deepEqual(pass.failed, [id]); assert.equal(pass.changes, 0);
  await assert.rejects(prefetchMonth(id), 'a copy does not count as a refresh');
  assert.equal((await planningStore().get<{ snapshot: Snapshot }>('baselines', `${id}:${monday}`))!.snapshot.fetchedAt, '2026-01-01T00:00:00.000Z');
  celcat('live'); reportCelcat(true);
  const live = await (await read(id, monday)).json() as Snapshot;
  assert.equal(live.backup, undefined); assert.deepEqual(live.courses.map(item => item.uid), ['live-' + monday]);
});

test('every group gets a copy of its year, renewed once a day, and the pass stops when CELCAT stops', async () => {
  const groups = ['G1-QS2QEJVB5994', 'G1-EG2LDXAM5995', 'G1-AE2BGJHX5997'];
  celcat('live');
  const first = await archiveDue(groups);
  assert.equal(first.due, 3); assert.equal(first.done, 3); assert.equal(first.stopped, false);
  assert.equal((await archiveDue(groups)).due, 0, 'recent copies are left alone');
  const others = ['G1-TS2PGRAD6003', 'G1-KL2GMWYW6004'];
  for (const id of others) await saveArchive({ groupId: id, start: year.start, end: year.end, fetchedAt: '2026-01-01T00:00:00.000Z', courses: [course(week)] });
  celcat('down');
  const during = await archiveDue(others);
  assert.equal(during.due, 2); assert.equal(during.done, 0); assert.equal(during.stopped, true); assert.ok(calls <= 3, `one group tried, ${calls} calls`);
  assert.ok(await backupSnapshot(others[0]!, week, addDay(week, 6)), 'the previous copy is still there');
});

test('a year that suddenly loses most of its courses replaces the copy only when read twice', async () => {
  const id = 'G1-TM2VJCBU5998', full = Array.from({ length: 10 }, (_, index) => course(addDay(week, index)));
  const save = (courses: CourseDTO[], fetchedAt: string) => saveArchive({ groupId: id, start: year.start, end: year.end, fetchedAt, courses });
  const kept = async () => (await planningStore().get<{ courses: CourseDTO[] }>('archives', id))!.courses.length;
  assert.equal(await save(full, '2026-12-01T00:00:00.000Z'), true);
  assert.equal(await save([], '2026-12-02T00:00:00.000Z'), false); assert.equal(await kept(), 10);
  assert.equal(await save([], '2026-12-03T00:00:00.000Z'), true); assert.equal(await kept(), 0);
});
