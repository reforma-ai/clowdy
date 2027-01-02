import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { NoAnswer, NoPlace } from '../src/backend/automations/deviceRuns';
import { type CloudAutomations, cloudAutomations } from './automation-cloud-fixture';
import { play } from './automation-devices-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

import type { DeviceRuns } from '../src/backend/automations/deviceRuns';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

const never = () => new Promise<never>(() => {});
const signedIn = { fake: { signIn: { status: 'signed-in', account: { method: 'subscription' } } } };
/** A script that writes down each time it ran. */
const counted = (more = '') => {
    const file = join(tempDir('automation-count'), 'ran');
    return {
        flow: [{ script: 'work', run: `echo ran >> '${file}'${more}` }],
        times: () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0),
    };
};
/** Changes what becomes of the next questions of one kind, one after another. */
const intercept = <K extends 'start' | 'retry'>(
    c: CloudAutomations,
    what: K,
    ...steps: ((ask: () => ReturnType<DeviceRuns[K]>) => Promise<unknown>)[]
) => {
    const original = (c.device[what] as (...args: unknown[]) => ReturnType<DeviceRuns[K]>).bind(c.device);
    Object.assign(c.device, {
        [what]: (...args: unknown[]) => {
            const step = steps.shift();
            return step ? step(() => original(...args)) : original(...args);
        },
    });
};

describe('a start', () => {
    test('by hand works on the device as the account and its copy is in Cloud', async () => {
        const c = await cloudAutomations();
        const automation = await c.create();
        expect(automation).toMatchObject({
            enabled: false,
            version: 1,
            verifiedVersion: 1,
            place: { machineId: c.machineId },
        });
        const { id } = await c.start(automation.id);
        const run = await c.until(id, 'succeeded');
        expect(run).toMatchObject({
            automation: { id: automation.id, name: 'Upkeep', version: 1 },
            trigger: { type: 'manual', by: { kind: 'person' } },
            stepsTotal: 1,
            stepsDone: 1,
            steps: [{ stepId: 'work', kind: 'script', state: 'succeeded', exitCode: 0 }],
            device: { machineId: c.machineId, online: true },
        });
    });

    test('waits for a device that is away and begins when it is back', async () => {
        const c = await cloudAutomations();
        const { flow, times } = counted();
        const automation = await c.create({ flow });
        c.leave();
        const { id } = await c.start(automation.id);
        await c.until(id, run => run.wait?.for === 'device' && run.wait.reason === 'device_offline');
        expect(c.onDevice(id)).toBeUndefined();
        await c.comeBack();
        await c.until(id, 'succeeded');
        expect(times()).toBe(1);
    });

    test('of a schedule reaches the device by itself', async () => {
        const c = await cloudAutomations();
        const automation = await c.create({ triggers: [{ type: 'schedule', every: { minutes: 5 } }] });
        await c.enable(automation.id);
        await c.store.db.write(tx => tx.execute('UPDATE automation_schedules SET "nextAt"=$1', [Date.now() - 1000]));
        c.runner.wake();
        const [run] = await waitFor(async () => {
            const runs = await c.runs();
            return runs.length > 0 && runs;
        }, 'the run');
        expect((await c.until(run!.id, 'succeeded')).trigger.type).toBe('schedule');
        expect(c.onDevice(run!.id)?.trigger.type).toBe('schedule');
    });

    test('whose answer is lost is taken over, and the work is done once', async () => {
        const c = await cloudAutomations();
        const { flow, times } = counted();
        const automation = await c.create({ flow });
        let asked = 0;
        intercept(c, 'start', async ask => {
            await ask();
            throw new NoAnswer('lost');
        });
        const start = c.device.start.bind(c.device);
        c.device.start = (...args) => {
            asked++;
            return start(...args);
        };
        const { id } = await c.start(automation.id);
        await c.until(id, 'succeeded');
        expect({ asked, times: times() }).toEqual({ asked: 1, times: 1 });
    });

    test('that never arrived is sent again with the same ID', async () => {
        const c = await cloudAutomations();
        const { flow, times } = counted();
        const automation = await c.create({ flow });
        intercept(c, 'start', async () => {
            throw new NoAnswer('lost');
        });
        const { id } = await c.start(automation.id);
        await c.until(id, 'succeeded');
        expect(times()).toBe(1);
    });

    test('has places of its own beside the questions that wait for news', async () => {
        const c = await cloudAutomations();
        const automation = await c.create({ flow: [{ script: 'work', run: 'sleep 30' }] });
        const { id } = await c.start(automation.id);
        await c.until(id, 'running');
        const wait = { runs: [{ runId: id, after: 1_000_000 }], waitMs: 5000 };
        const held = Array.from({ length: 20 }, () =>
            c.device.progress(c.machineId, c.space.id, wait).catch(error => error)
        );
        const full = await Promise.any(
            held.map(each => each.then(answer => (answer instanceof NoPlace ? answer : never())))
        );
        expect(full).toBeInstanceOf(NoPlace);
        const second = await c.start(automation.id);
        await c.until(second.id, ({ state }) => state !== 'waiting_device' && state !== 'queued', 3000);
        for (const run of [id, second.id]) await c.request(c.admin, 'POST', `automation-runs/${run}/cancel`, {});
    });

    test('with a known ID starts nothing twice', async () => {
        const c = await cloudAutomations();
        const { flow, times } = counted();
        const automation = await c.create({ flow });
        intercept(c, 'start', async ask => {
            await ask();
            await ask();
            return ask();
        });
        const { id } = await c.start(automation.id);
        await c.until(id, 'succeeded');
        expect(times()).toBe(1);
    });

    test('that is cancelled on its way is stopped on the device', async () => {
        const c = await cloudAutomations();
        const automation = await c.create({ flow: [{ script: 'work', run: 'sleep 60' }] });
        let arrived = () => {};
        const onItsWay = new Promise<void>(resolve => {
            arrived = resolve;
        });
        let go = () => {};
        const held = new Promise<void>(resolve => {
            go = resolve;
        });
        intercept(c, 'start', async ask => {
            const answer = await ask();
            arrived();
            await held;
            return answer;
        });
        const { id } = await c.start(automation.id);
        await onItsWay;
        expect(c.onDevice(id)).toBeDefined();
        expect(c.ok(await c.request(c.admin, 'POST', `automation-runs/${id}/cancel`, {}))).toMatchObject({
            state: 'cancelled',
        });
        go();
        await waitFor(() => c.onDevice(id)?.state === 'cancelled', 'the device to stop it', 15_000);
        expect((await c.run(id)).state).toBe('cancelled');
    });

    test('that comes after its stop never runs', async () => {
        const c = await cloudAutomations();
        const { flow, times } = counted();
        const automation = await c.create({ flow });
        let answer: unknown;
        let done = () => {};
        const finished = new Promise<void>(resolve => {
            done = resolve;
        });
        intercept(c, 'start', async ask => {
            const { id } = (await c.runs())[0]!;
            await c.request(c.admin, 'POST', `automation-runs/${id}/cancel`, {});
            await waitFor(
                async () => (await c.store.db.read(tx => tx.all('SELECT * FROM automation_stops'))).length === 0,
                'the stop to arrive'
            );
            answer = await ask();
            done();
            return answer;
        });
        const { id } = await c.start(automation.id);
        await finished;
        expect(answer).toEqual({ taken: false, later: false, reason: 'stopped' });
        expect(c.onDevice(id)).toBeUndefined();
        expect(times()).toBe(0);
        expect((await c.run(id)).state).toBe('cancelled');
    });

    test('waits for a device that is not ready, says what is missing and asks again', async () => {
        const c = await cloudAutomations({
            script: async function* (turn) {
                yield* turn.call('automation_done', { result: 'Done' });
                yield { type: 'done' };
            },
        });
        const automation = await c.create({ flow: [{ agent: 'work', do: 'Do it' }] });
        play(c, { fake: { signIn: { status: 'signed-out' } } });
        const { id } = await c.start(automation.id);
        const waiting = await c.until(id, run => run.wait?.for === 'device' && run.wait.reason === 'device_not_ready');
        expect(waiting.wait).toMatchObject({ text: expect.stringContaining('igned') });
        expect(c.onDevice(id)).toBeUndefined();
        // One with scripts alone needs no agent.
        const scripts = await c.create({ name: 'Scripts' });
        await c.until((await c.start(scripts.id)).id, 'succeeded');
        play(c, signedIn);
        await c.until(id, 'succeeded');
    });
});

describe('a retry', () => {
    const failing = () => {
        const flag = join(tempDir('automation-flag'), 'fixed');
        return {
            flow: [{ script: 'work', run: `test -f '${flag}'` }],
            fix: () => writeFileSync(flag, ''),
        };
    };
    const failed = async () => {
        const c = await cloudAutomations();
        const { flow, fix } = failing();
        const automation = await c.create({ flow });
        const { id } = await c.start(automation.id);
        await c.until(id, 'failed');
        const retry = (body: object = {}, token = c.admin) =>
            c.request<any>(token, 'POST', `automation-runs/${id}/retry`, body);
        return { c, id, fix, retry, automation };
    };

    test('goes on with the failed run, and a repeat with the same key does nothing', async () => {
        const { c, id, fix, retry } = await failed();
        fix();
        const first = await retry({ idempotencyKey: 'retry-key-1' }, c.bob.credential.token);
        expect(first.status).toBe(200);
        expect(first.body.finishedAt).toBeUndefined();
        await c.until(id, 'succeeded');
        expect((await retry({ idempotencyKey: 'retry-key-1' })).body).toMatchObject({ state: 'succeeded' });
        expect((await retry()).body).toMatchObject({ reason: 'run_state' });
    });

    test('whose answer is lost is followed all the same', async () => {
        const { c, id, fix, retry } = await failed();
        fix();
        intercept(c, 'retry', async ask => {
            await ask();
            throw new NoAnswer('lost');
        });
        expect((await retry()).body).toMatchObject({ state: 'retrying' });
        await c.until(id, 'succeeded');
    });

    test('that never arrived leaves the run failed', async () => {
        const { c, id, retry } = await failed();
        intercept(c, 'retry', async () => {
            throw new NoAnswer('lost');
        });
        await retry();
        await c.until(id, run => run.state === 'failed' && run.finishedAt !== undefined);
    });

    test('is refused without the device, without access and for an automation nobody confirmed', async () => {
        const { c, retry, automation } = await failed();
        expect((await retry({}, c.dan.credential.token)).status).toBe(404);
        c.leave();
        expect((await retry()).body).toMatchObject({ reason: 'device_offline' });
        await c.comeBack();
        await c.agent('PUT', `automations/${automation.id}`, { document: c.document(), baseVersion: 1 });
        expect((await retry()).body).toMatchObject({ reason: 'not_verified' });
    });
});

test('a folder of the Space that the device cannot reach holds up no automation of another folder', async () => {
    const c = await cloudAutomations();
    const reply = await c.f.call(c.admin, `/v1/spaces/${c.space.id}/folders`, 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'locked', gitUrl: 'https://github.com/acme/locked.git' }),
    });
    const { id } = (await reply.json()) as { id: string };
    await c.store.db.write(tx =>
        tx.execute('UPDATE space_folders SET "gitUrl"=$1 WHERE id=$2', [`${c.server.url}/acme/locked.git`, id])
    );
    const other = await c.create({ name: 'Other', where: { device: 'Workspace', folder: 'locked' } });
    const { id: waiting } = await c.start(other.id);
    await c.until(waiting, run => JSON.stringify(run.wait ?? '').includes('locked'));
    const own = await c.create();
    await c.until((await c.start(own.id)).id, 'succeeded');
});
