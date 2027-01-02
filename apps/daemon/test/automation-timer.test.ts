import { afterEach, describe, expect, test } from 'bun:test';

import { type AutomationStoreFixture, automationStore, DAY, DIALECTS, HOUR, MINUTE } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';

afterEach(closeFixtures);

const every = (minutes: number) => ({ type: 'schedule' as const, every: { minutes } });
const nextAt = async (c: AutomationStoreFixture) =>
    (await c.rows<{ nextAt: number }>('SELECT "nextAt" FROM automation_schedules ORDER BY position')).map(row =>
        Number(row.nextAt)
    );
const stops = async (c: AutomationStoreFixture) =>
    (await c.rows<{ runId: string }>('SELECT "runId" FROM automation_stops ORDER BY "runId"')).map(
        ({ runId }) => runId
    );
const read = async (c: AutomationStoreFixture, id: string) => c.ok(await c.alice('GET', `automation-runs/${id}`));
const scheduled = async (c: AutomationStoreFixture, minutes = 5) => {
    const { id } = await c.create({ triggers: [every(minutes)] });
    await c.enable(id);
    return id;
};
/** Ends a run the way a device does. */
const finish = async (c: AutomationStoreFixture, id: string, seq = 9) => {
    await c.report(id, { seq, state: 'succeeded', finishedAt: c.clock.now });
    await c.settle();
};
const closeDevice = (c: AutomationStoreFixture) =>
    c.store.db.write(tx => tx.execute('DELETE FROM organization_resource_access WHERE "resourceId"=$1', [c.laptop.id]));

for (const dialect of DIALECTS) {
    describe(dialect, () => {
        test('each time makes one run with the time it was planned for, and sets the next', async () => {
            const c = await automationStore(dialect);
            const start = c.clock.now;
            await scheduled(c);
            await c.pass(5 * MINUTE - 1);
            expect(await c.runs()).toEqual([]);
            await c.pass(1);
            await c.settle();
            const [first, ...none] = await c.runs();
            expect(none).toEqual([]);
            expect(first).toMatchObject({
                state: 'waiting_device',
                trigger: { type: 'schedule', at: start + 5 * MINUTE },
                wait: { for: 'device', reason: 'device_offline', until: start + 5 * MINUTE + HOUR },
            });
            expect(await nextAt(c)).toEqual([start + 10 * MINUTE]);
            await c.take(first!.id);
            await finish(c, first!.id);
            await c.pass(5 * MINUTE);
            expect(await c.runs()).toHaveLength(2);
        });

        test('a crash neither loses nor doubles a run', async () => {
            const c = await automationStore(dialect);
            const id = await scheduled(c);
            await c.server.automationRunner.stop();
            c.clock.now += 5 * MINUTE;
            const before = await nextAt(c);
            const crash = new Error('Cloud went down');
            const broken = await c.store.db
                .write(async tx => {
                    expect(await c.cloud().services.runs.fireSchedules(tx, id)).toBeString();
                    throw crash;
                })
                .catch(error => error);
            expect(broken).toBe(crash);
            expect(await c.rows('SELECT id FROM automation_runs')).toEqual([]);
            expect(await nextAt(c)).toEqual(before);

            await c.restart();
            await c.settle();
            expect(await c.runs()).toHaveLength(1);
            await c.restart();
            await c.settle();
            expect(await c.runs()).toHaveLength(1);
        });

        test('times missed while Cloud was away make one run, which still gets time to start', async () => {
            const c = await automationStore(dialect);
            const start = c.clock.now;
            await scheduled(c);
            await c.server.automationRunner.stop();
            c.clock.now += 3 * HOUR + 2 * MINUTE;
            await c.restart();
            await c.settle();
            const runs = await c.runs();
            expect(runs).toHaveLength(1);
            expect(runs[0]!.trigger.at).toBe(start + 3 * HOUR);
            expect(await nextAt(c)).toEqual([start + 3 * HOUR + 5 * MINUTE]);
        });

        test('a time that was missed for more than an hour still has a few minutes to start', async () => {
            const c = await automationStore(dialect);
            await scheduled(c, 24 * 60);
            await c.server.automationRunner.stop();
            c.clock.now += DAY + 2 * HOUR;
            await c.restart();
            await c.settle();
            expect((await c.runs())[0]).toMatchObject({
                state: 'waiting_device',
                wait: { until: c.clock.now + 5 * MINUTE },
            });
        });

        test('an automation that is off starts nothing, and by hand it works', async () => {
            const c = await automationStore(dialect);
            const id = await scheduled(c);
            await c.enable(id, false);
            await c.pass(HOUR);
            expect(await c.runs()).toEqual([]);
            expect((await c.startRun(id)).state).toBe('waiting_device');
            // On again, it counts from now and makes up for nothing.
            await c.enable(id);
            expect(await nextAt(c)).toEqual([c.clock.now + 5 * MINUTE]);
        });

        test('a device that is away for an hour ends the run with the reason, and only one waits for it', async () => {
            const c = await automationStore(dialect);
            const start = c.clock.now;
            await scheduled(c);
            for (let minutes = 5; minutes < 65; minutes += 5) await c.sleepTo(start + minutes * MINUTE);
            expect(await c.runs()).toHaveLength(1);
            await c.sleepTo(start + 65 * MINUTE);
            await c.settle();
            const runs = await c.runs('?filter=finished');
            expect(runs).toEqual([
                expect.objectContaining({
                    state: 'failed',
                    failure: 'device_offline',
                    error: 'The device was offline when the run had to start',
                    finishedAt: start + 65 * MINUTE,
                }),
            ]);
            // It was never sent, so there is nothing to stop.
            expect(await stops(c)).toEqual([]);
            await c.sleepTo(start + 70 * MINUTE);
            expect(await c.runs('?filter=active')).toHaveLength(1);
        });

        test('two schedules that come together make one run', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create({ triggers: [every(5), every(10)] });
            await c.enable(id);
            await c.pass(10 * MINUTE);
            expect(await c.runs()).toHaveLength(1);
        });

        test('at most three runs work, and the rest stand in line in order', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const ids: string[] = [];
            for (let i = 0; i < 5; i++) ids.push((await c.startRun(id)).id);
            await c.settle();
            const states = async () => {
                const runs = new Map((await c.runs()).map(run => [run.id, run]));
                return ids.map(each => runs.get(each)!.state);
            };
            expect(await states()).toEqual(['waiting_device', 'waiting_device', 'waiting_device', 'queued', 'queued']);
            expect((await read(c, ids[4]!)).wait).toMatchObject({ for: 'line', ahead: 1 });
            for (const each of ids.slice(0, 3)) await c.take(each);
            await c.report(ids[0]!, { seq: 2, state: 'waiting_user', wait: { since: c.clock.now } });
            await c.pass(2 * HOUR);
            // One that waits for a person keeps its place.
            expect(await states()).toEqual(['waiting_user', 'preparing', 'preparing', 'queued', 'queued']);
            await finish(c, ids[1]!);
            expect(await states()).toEqual(['waiting_user', 'succeeded', 'preparing', 'waiting_device', 'queued']);
            // It waited for its turn and not for the device, so its hour begins now.
            expect((await read(c, ids[3]!)).wait).toMatchObject({ until: c.clock.now + HOUR });
            await c.alice('POST', `automation-runs/${ids[3]}/cancel`, {});
            expect(await states()).toEqual(['waiting_user', 'succeeded', 'preparing', 'cancelled', 'waiting_device']);
            // Another automation has a line of its own.
            const other = await c.create({ name: 'Other' });
            expect((await c.startRun(other.id)).state).toBe('waiting_device');
        });

        test('the line by hand has an end', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            await c.server.automationRunner.stop();
            for (let i = 0; i < 53; i++) await c.startRun(id);
            expect((await c.alice('POST', `automations/${id}/runs`, {})).body).toMatchObject({ reason: 'too_many' });
        });

        test('a report counts once, in order, and only from the device that has the run', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const run = await c.startRun(id);
            await c.settle();
            // Nobody has it yet.
            expect(await c.report(run.id, { seq: 4 })).toBe(false);
            await c.take(run.id);
            expect(await c.report(run.id, { seq: 4, state: 'succeeded' }, c.bobs.id)).toBe(false);
            expect(await c.report('atr_unknown', { seq: 4 })).toBe(false);
            expect(await c.report(run.id, { seq: 4, workMs: 400 })).toBe(true);
            const kept = await read(c, run.id);
            expect(kept).toMatchObject({ state: 'running', workMs: 400, currentSteps: [{ stepId: 'work' }] });
            for (const seq of [4, 3, 1])
                expect(await c.report(run.id, { seq, state: 'failed', workMs: 1 })).toBe(false);
            expect(await c.report(run.id, { seq: 9, state: 'queued' })).toBe(false);
            expect(await read(c, run.id)).toEqual(kept);
            expect(
                await c.report(run.id, { seq: 7, state: 'succeeded', result: 'Done', finishedAt: c.clock.now + DAY })
            ).toBe(true);
            const ended = await read(c, run.id);
            expect(ended).toMatchObject({ state: 'succeeded', result: 'Done', finishedAt: c.clock.now });
            expect(await c.report(run.id, { seq: 8, state: 'running' })).toBe(false);
            expect(await read(c, run.id)).toEqual(ended);
        });

        test('a cancel ends what no device has, and is kept for a device that is away', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const [fresh, sent, taken] = [await c.startRun(id), await c.startRun(id), await c.startRun(id)];
            await c.settle();
            await c.store.db.write(tx =>
                tx.execute('UPDATE automation_runs SET "sentAt"=$2 WHERE id=$1', [sent.id, c.clock.now])
            );
            await c.take(taken.id);
            const cancel = async (run: { id: string }) =>
                c.ok(await c.bob('POST', `automation-runs/${run.id}/cancel`, {}));
            expect(await cancel(fresh)).toMatchObject({
                state: 'cancelled',
                cancelledBy: { userId: c.people.bob.user.id },
            });
            expect(await stops(c)).toEqual([]);
            // A start may have arrived though its answer did not.
            expect(await cancel(sent)).toMatchObject({ state: 'cancelled' });
            expect(await stops(c)).toEqual([sent.id]);
            const asked = await cancel(taken);
            expect(asked).toMatchObject({ state: 'preparing', cancelRequestedAt: c.clock.now });
            expect(asked.finishedAt).toBeUndefined();
            expect((await stops(c)).sort()).toEqual([sent.id, taken.id].sort());
            await c.restart();
            await c.pass(3 * DAY);
            expect((await stops(c)).sort()).toEqual([sent.id, taken.id].sort());
            await c.report(taken.id, { seq: 5, state: 'cancelled' });
            expect(await read(c, taken.id)).toMatchObject({ state: 'cancelled' });
            expect((await c.bob('POST', `automation-runs/${taken.id}/cancel`, {})).body).toMatchObject({
                reason: 'run_state',
            });
        });

        test('a cancelled run that fails before its stop arrives is a cancelled one', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const [cancelled, other] = [await c.startRun(id), await c.startRun(id)];
            await c.settle();
            for (const run of [cancelled, other]) await c.take(run.id);
            await c.alice('POST', `automation-runs/${cancelled.id}/cancel`, {});
            for (const run of [cancelled, other])
                await c.report(run.id, { seq: 5, state: 'failed', error: 'Broke off' });
            expect(await read(c, cancelled.id)).toMatchObject({ state: 'cancelled', error: 'Broke off' });
            expect(await read(c, other.id)).toMatchObject({ state: 'failed' });
            expect((await c.alice('POST', `automation-runs/${cancelled.id}/retry`, {})).body).toMatchObject({
                reason: 'run_state',
            });
        });

        test('access that is taken away ends the runs of the device with the reason, and the stop is kept', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const [works, waits] = [await c.startRun(id), await c.startRun(id)];
            await c.settle();
            await c.take(works.id);
            await closeDevice(c);
            await c.pass(MINUTE);
            expect(await read(c, works.id)).toMatchObject({ state: 'failed', failure: 'access_lost' });
            expect(await stops(c)).toEqual([works.id]);
            expect(await c.report(works.id, { seq: 99, state: 'succeeded' })).toBe(false);
            await c.pass(HOUR);
            expect(await read(c, waits.id)).toMatchObject({ state: 'failed', failure: 'access_lost' });
            expect(await stops(c)).toEqual([works.id]);
        });

        test('a folder that leaves the Space ends the run that works in it', async () => {
            const c = await automationStore(dialect);
            const folder = c.ok(await c.alice('POST', 'folders', { name: 'web' }));
            const { id } = await c.create({ where: { device: 'Laptop', folder: 'web' } });
            const run = await c.startRun(id);
            await c.settle();
            await c.take(run.id);
            await c.store.db.write(tx => tx.execute('DELETE FROM space_folders WHERE id=$1', [folder.id]));
            await c.settle();
            expect(await read(c, run.id)).toMatchObject({ state: 'failed', failure: 'access_lost' });
        });

        test('a change that nobody confirmed ends a run that waits, and lets one that works go on', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const [works, waits] = [await c.startRun(id), await c.startRun(id)];
            await c.settle();
            await c.take(works.id);
            await c.agent('PUT', `automations/${id}`, { document: c.document({ description: 'New' }), baseVersion: 1 });
            await c.pass(15 * MINUTE);
            expect(await read(c, waits.id)).toMatchObject({ state: 'failed', failure: 'automation_changed' });
            expect(await read(c, works.id)).toMatchObject({ state: 'preparing' });
            expect((await c.alice('POST', `automation-runs/${works.id}/again`, {})).body).toMatchObject({
                reason: 'not_verified',
            });
        });

        test('a run in line takes the newest verified version when it starts, with its device and folder', async () => {
            const c = await automationStore(dialect);
            const folder = c.ok(await c.alice('POST', 'folders', { name: 'web' }));
            const { id } = await c.create();
            const [first, second, third, queued] = [
                await c.startRun(id),
                await c.startRun(id),
                await c.startRun(id),
                await c.startRun(id),
            ];
            await c.settle();
            // The first has left for its device, so it may be there by its own version already.
            await c.store.db.write(tx =>
                tx.execute('UPDATE automation_runs SET "sentAt"=$2 WHERE id=$1', [first.id, c.clock.now])
            );
            await c.take(third.id);
            c.ok(
                await c.alice('PUT', `automations/${id}`, {
                    document: c.document({
                        name: 'Care',
                        where: { device: 'Laptop', folder: 'web' },
                        flow: [
                            { script: 'work', run: 'echo new' },
                            { script: 'more', run: 'echo more' },
                        ],
                    }),
                    baseVersion: 1,
                })
            );
            expect(await read(c, queued.id)).toMatchObject({ state: 'queued', automation: { version: 1 } });
            await finish(c, third.id);
            await c.pass(15 * MINUTE);
            const at = async (run: { id: string }) => {
                const { automation, stepsTotal, document } = await read(c, run.id);
                return [automation.version, automation.name, stepsTotal, document.where.folder];
            };
            expect(await at(first)).toEqual([1, 'Upkeep', 1, undefined]);
            expect(await at(third)).toEqual([1, 'Upkeep', 1, undefined]);
            expect(await at(second)).toEqual([2, 'Care', 2, 'web']);
            expect(await at(queued)).toEqual([2, 'Care', 2, 'web']);
            expect(await c.rows('SELECT "folderId" FROM automation_runs WHERE id=$1', [queued.id])).toEqual([
                { folderId: folder.id },
            ]);
            // One that nobody confirmed is taken by none.
            await c.agent('PUT', `automations/${id}`, { document: c.document({ name: 'Worse' }), baseVersion: 2 });
            await c.pass(15 * MINUTE);
            expect(await read(c, queued.id)).toMatchObject({
                state: 'failed',
                failure: 'automation_changed',
                automation: { version: 2 },
            });
        });

        test('runs of somebody who lost access before they began are cancelled with the reason', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const byBob = async () => c.ok(await c.bob('POST', `automations/${id}/runs`, {}));
            const works = await byBob();
            const [waits, own] = [await byBob(), await c.startRun(id)];
            const inLine = await byBob();
            await c.settle();
            await c.take(works.id);
            await c.store.db.write(tx =>
                tx.execute('DELETE FROM memberships WHERE "teamId"=$1 AND "userId"=$2', [
                    c.org.id,
                    c.people.bob.user.id,
                ])
            );
            await c.pass(15 * MINUTE);
            await c.settle();
            for (const run of [waits, inLine])
                expect(await read(c, run.id)).toMatchObject({
                    state: 'cancelled',
                    failure: 'starter_lost_access',
                    error: 'The person who started the run has no access to the Space any more',
                });
            expect(await read(c, works.id)).toMatchObject({ state: 'preparing' });
            expect(await read(c, own.id)).toMatchObject({ state: 'waiting_device' });
            expect(await stops(c)).toEqual([]);
        });

        test('a second cancel after a minute closes the run in Cloud and frees its place', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const [stuck, , , next] = [
                await c.startRun(id),
                await c.startRun(id),
                await c.startRun(id),
                await c.startRun(id),
            ];
            await c.settle();
            await c.take(stuck.id);
            await c.report(stuck.id);
            const cancel = async () => c.ok(await c.bob('POST', `automation-runs/${stuck.id}/cancel`, {}));
            expect(await cancel()).toMatchObject({ state: 'running' });
            await c.pass(MINUTE);
            expect(await cancel()).toMatchObject({ state: 'running' });
            expect(await read(c, next.id)).toMatchObject({ state: 'queued' });
            await c.pass(1);
            const closed = await cancel();
            expect(closed).toMatchObject({ state: 'cancelled', note: 'may_still_run', finishedAt: c.clock.now });
            expect(await read(c, next.id)).toMatchObject({ state: 'waiting_device' });
            expect(await stops(c)).toEqual([stuck.id]);
            expect(await c.report(stuck.id, { seq: 9, state: 'succeeded' })).toBe(false);
            expect(await read(c, stuck.id)).toMatchObject({ state: 'cancelled', note: 'may_still_run' });
        });

        test('a clock that goes back moves the next times and the time to start with it', async () => {
            const c = await automationStore(dialect);
            await scheduled(c);
            const daily = await c.create({
                name: 'Daily',
                triggers: [
                    {
                        type: 'schedule',
                        days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
                        at: '12:00',
                        timezone: 'UTC',
                    },
                ],
            });
            await c.enable(daily.id);
            await c.pass(5 * MINUTE);
            const [run] = await c.runs();
            await c.sleepTo(c.clock.now - DAY);
            const now = c.clock.now;
            expect((await nextAt(c)).sort()).toEqual([now + 5 * MINUTE, now + 2 * HOUR - 5 * MINUTE].sort());
            expect((await read(c, run!.id)).wait.until).toBe(now + HOUR);
            await c.restart();
            await c.sleepTo(now - DAY);
            expect((await nextAt(c)).sort()).toEqual(
                [now - DAY + 5 * MINUTE, now - DAY + 2 * HOUR - 5 * MINUTE].sort()
            );
            // Put right by a little, it fires nothing twice.
            await c.sleepTo(now - DAY + 5 * MINUTE);
            const before = [(await c.runs()).length, await nextAt(c)];
            await c.sleepTo(c.clock.now - 1000);
            expect([(await c.runs()).length, await nextAt(c)]).toEqual(before);
        });

        test('an automation keeps its last 1000 finished runs', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const other = await c.create({ name: 'Other' });
            const [model, open, kept] = [await c.startRun(id), await c.startRun(id), await c.startRun(other.id)];
            await c.settle();
            for (const run of [model, open, kept]) await c.take(run.id);
            for (const run of [model, kept]) await finish(c, run.id);
            const columns = Object.keys((await c.rows('SELECT * FROM automation_runs LIMIT 1'))[0]!);
            await c.store.db.write(async tx => {
                for (let copy = 1; copy <= 1450; copy++)
                    await tx.execute(
                        `INSERT INTO automation_runs (${columns.map(name => `"${name}"`).join(',')})
                         SELECT ${columns.map(name => (name === 'id' ? "id||'-'||$2" : name === 'position' ? 'position+$3' : `"${name}"`)).join(',')}
                         FROM automation_runs WHERE id=$1`,
                        [model.id, String(copy), 1000 + copy]
                    );
            });
            await c.pass(HOUR);
            const left = await c.rows<{ id: string }>(
                'SELECT id FROM automation_runs WHERE "automationId"=$1 AND "finishedAt" IS NOT NULL ORDER BY position',
                [id]
            );
            expect(left).toHaveLength(1000);
            expect(left[0]!.id).toBe(`${model.id}-451`);
            expect((await read(c, open.id)).state).toBe('preparing');
            expect((await read(c, kept.id)).state).toBe('succeeded');
        });

        test('a pull request is a link only on the Git host of the folder, over https', async () => {
            const c = await automationStore(dialect);
            c.ok(await c.alice('POST', 'folders', { name: 'web', gitUrl: 'git@github.com:acme/web.git' }));
            const run = await c.startRun((await c.create()).id);
            await c.settle();
            await c.take(run.id);
            await c.report(run.id, {
                pullRequests: [
                    { url: 'https://github.com/acme/web/pull/1', number: 1 },
                    { url: 'https://github.com.evil.example/acme/web/pull/2', number: 2 },
                ],
            });
            expect((await read(c, run.id)).pullRequests).toEqual([
                { url: 'https://github.com/acme/web/pull/1', number: 1 },
                { text: 'https://github.com.evil.example/acme/web/pull/2', number: 2 },
            ]);
        });

        test('runs are kept for 90 days, and a deleted automation for as long as it has any', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const [old, open] = [await c.startRun(id), await c.startRun(id)];
            await c.settle();
            for (const run of [old, open]) await c.take(run.id);
            await finish(c, old.id);
            await c.alice('DELETE', `automations/${id}`);
            await c.pass(90 * DAY - MINUTE);
            expect((await c.runs()).map(run => run.id)).toEqual([open.id, old.id]);
            await c.pass(HOUR);
            expect((await c.runs()).map(run => run.id)).toEqual([open.id]);
            await finish(c, open.id);
            await c.pass(90 * DAY + HOUR);
            expect(await c.runs()).toEqual([]);
            for (const table of ['automations', 'automation_versions'])
                expect(await c.rows(`SELECT * FROM ${table}`)).toEqual([]);
        });

        test('runs come in pages, newest first, and by what they do', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const other = await c.create({ name: 'Other' });
            const made = [await c.startRun(id), await c.startRun(other.id), await c.startRun(id)].map(run => run.id);
            await c.settle();
            await c.take(made[0]!);
            await c.report(made[0]!, { seq: 3, state: 'failed', error: 'No' });
            const first = c.ok(await c.bob('GET', 'automation-runs?limit=2'));
            expect(first.runs.map((run: { id: string }) => run.id)).toEqual([made[2], made[1]]);
            const second = c.ok(await c.bob('GET', `automation-runs?limit=2&cursor=${first.nextCursor}`));
            expect(second).toMatchObject({ runs: [{ id: made[0], error: 'No' }], nextCursor: null });
            expect((await c.runs(`?automation=${other.id}`)).map(run => run.id)).toEqual([made[1]!]);
            expect((await c.runs('?filter=failed')).map(run => run.id)).toEqual([made[0]!]);
            expect(await c.runs('?filter=active')).toHaveLength(2);
        });
    });
}
