import { afterEach, describe, expect, test } from 'bun:test';
import { AUTOMATION_ACCESS_REVISION, MAX_AUTOMATION_ANSWER_BYTES } from '@clowdy/protocol';

import { readinessOfDevice } from '../src/backend/automationDevices/readiness';
import { startAutomationChat } from '../src/backend/automationDevices/start';
import { DeviceRuns, NoAnswer } from '../src/backend/automations/deviceRuns';
import { Turns } from '../src/backend/automations/turns';
import { type AutomationStoreFixture, automationStore, DIALECTS, HOUR } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { waitFor } from './helpers';

import type { AutomationRunReport } from '@clowdy/protocol';
import type { AutomationRunnerTimes } from '../src/backend/automations/runner';
import type { BackendDaemonTunnel } from '../src/backend/workspace/tunnel';

afterEach(closeFixtures);

type Asked = { runs: { runId: string; after: number }[]; waitMs: number };
type Play = (rest: string, body: any, signal: AbortSignal) => unknown;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const never = () => new Promise<never>(() => {});
const check = { answer: 'yes', reason: 'ready', fixedBy: 'nobody' };
const ready = { agents: check, project: check, git: check, agentList: [], pullRequestAccounts: [] };
const reportOf = (runId: string, more: Record<string, unknown> = {}) => ({
    runId,
    seq: 1,
    state: 'running',
    projectId: 'prj_1',
    steps: [{ stepId: 'work', kind: 'script', state: 'running', attempts: 1 }],
    pullRequests: [],
    workMs: 0,
    ...more,
});

/** Puts a device on the tunnel that answers whatever the test says, and nothing else of it is real. */
async function playDevice(c: AutomationStoreFixture, play: Play, times: Partial<AutomationRunnerTimes> = {}) {
    await c.store.db.write(tx => tx.execute('UPDATE machines SET "controllerRequired"=1 WHERE id=$1', [c.laptop.id]));
    const runner = c.server.automationRunner as unknown as {
        times: AutomationRunnerTimes;
        services: { tunnel: BackendDaemonTunnel };
    };
    Object.assign(runner.times, {
        notReadyMs: 100,
        noAnswerMs: 40,
        accessMs: 200,
        progressWaitMs: 1000,
        progressGapMs: 10,
        ...times,
    });
    const asked: { rest: string; body: any }[] = [];
    const device = { isOnline: true };
    Object.assign(runner.services.tunnel, {
        deviceRevision: (id: string) =>
            device.isOnline && id === c.laptop.id ? AUTOMATION_ACCESS_REVISION : undefined,
        ensureSpace: async () => ({ projectId: 'prj_1', folders: [] }),
        request: async (_connection: unknown, _machine: string, request: Request, rest: string) => {
            const body = await request.json();
            asked.push({ rest, body });
            const answer = await play(rest, body, request.signal);
            return answer instanceof Response ? answer : Response.json(answer);
        },
    });
    return {
        asked: (what: string) => asked.filter(({ rest }) => rest.endsWith(what)),
        device,
        wake: () => c.server.automationRunner.wake(),
    };
}

/** How many times Cloud writes while `work` goes on. */
async function writesDuring(c: AutomationStoreFixture, work: () => Promise<unknown>): Promise<number> {
    const { db } = c.store;
    const write = db.write.bind(db);
    let writes = 0;
    Object.assign(db, {
        write: (...args: Parameters<typeof write>) => {
            writes++;
            return write(...args);
        },
    });
    await work();
    Object.assign(db, { write });
    return writes;
}

const read = async (c: AutomationStoreFixture, id: string) => c.ok(await c.alice('GET', `automation-runs/${id}`));
/** A device that keeps a question about progress open until it is over. */
const holding = (body: Asked, signal: AbortSignal) =>
    new Promise(resolve => {
        const timer = setTimeout(() => resolve({ reports: [], unknown: [] }), body.waitMs);
        signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve({ reports: [], unknown: [] });
        });
    });

describe('a device that answers at once with nothing new', () => {
    test('is asked about progress less and less often, and nothing is written', async () => {
        const c = await automationStore('sqlite');
        const run = await c.startRun((await c.create()).id);
        await c.settle();
        await c.take(run.id);
        let isOld = true;
        const d = await playDevice(c, (rest, { runs }: Asked) =>
            rest.endsWith('progress')
                ? { reports: [reportOf(runs[0]!.runId, { seq: isOld ? 1 : 2 })], unknown: [] }
                : ready
        );
        d.wake();
        await waitFor(async () => (await read(c, run.id)).state === 'running', 'the first report');
        const before = d.asked('progress').length;
        expect(await writesDuring(c, () => sleep(700))).toBe(0);
        // 40, 80, 160 and 320 ms apart.
        expect(d.asked('progress').length - before).toBeLessThanOrEqual(6);
        isOld = false;
        await waitFor(
            async () => Number((await c.rows('SELECT "deviceSeq" AS n FROM automation_runs'))[0]!.n) === 2,
            'news'
        );
    });

    test('and with news each time is asked at most once in each gap', async () => {
        const c = await automationStore('sqlite');
        const run = await c.startRun((await c.create()).id);
        await c.settle();
        await c.take(run.id);
        const d = await playDevice(
            c,
            (_, { runs }: Asked) => ({ reports: [reportOf(run.id, { seq: runs[0]!.after + 1 })], unknown: [] }),
            { progressGapMs: 100 }
        );
        d.wake();
        await sleep(550);
        expect(d.asked('progress').length).toBeWithin(3, 8);
    });

    test('that does not take its stops hears them again after growing pauses', async () => {
        const c = await automationStore('sqlite');
        const run = await c.startRun((await c.create()).id);
        await c.settle();
        await c.take(run.id);
        await c.alice('POST', `automation-runs/${run.id}/cancel`, {});
        let takes = false;
        const d = await playDevice(c, (rest, body, signal) => {
            if (rest.endsWith('stop')) return { stopped: takes ? [run.id] : [] };
            return holding(body, signal);
        });
        const started = performance.now();
        // The clock of Cloud stands still here, so it is moved for the pauses.
        const clock = setInterval(() => {
            c.clock.now += 10;
        }, 10);
        d.wake();
        await sleep(700);
        expect(d.asked('stop').length).toBeWithin(2, 8);
        expect(await c.rows('SELECT "runId" FROM automation_stops')).toEqual([{ runId: run.id }]);
        takes = true;
        await waitFor(async () => (await c.rows('SELECT 1 FROM automation_stops')).length === 0, 'the stop');
        clearInterval(clock);
        expect(performance.now() - started).toBeLessThan(4000);
    });
});

describe('an answer without an end is read up to its limit', () => {
    const flood = () => {
        const sent = { bytes: 0, isCancelled: false };
        const chunk = new Uint8Array(64 * 1024).fill(97);
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                sent.bytes += chunk.length;
                if (sent.bytes > 64 * 1024 * 1024) controller.close();
                else controller.enqueue(chunk);
            },
            cancel() {
                sent.isCancelled = true;
            },
        });
        return { sent, response: new Response(body, { headers: { 'content-type': 'application/json' } }) };
    };
    const SLACK = 256 * 1024;

    for (const [what, limit] of [
        ['start', MAX_AUTOMATION_ANSWER_BYTES.taken],
        ['retry', MAX_AUTOMATION_ANSWER_BYTES.taken],
        ['progress', MAX_AUTOMATION_ANSWER_BYTES.progress],
        ['stop', MAX_AUTOMATION_ANSWER_BYTES.stopped],
    ] as const)
        test(`of ${what}`, async () => {
            const { sent, response } = flood();
            const device = new DeviceRuns({ request: async () => response } as unknown as BackendDaemonTunnel);
            const ask =
                what === 'stop'
                    ? device.stop('mch', { runs: [{ runId: 'atr_1', reason: 'x' }] })
                    : (device[what] as (...args: unknown[]) => Promise<unknown>)('mch', 'spc', { runId: 'atr_1' });
            expect(await ask.catch(error => error)).toBeInstanceOf(NoAnswer);
            expect(sent.bytes).toBeLessThanOrEqual(limit + SLACK);
            expect(sent.isCancelled).toBe(true);
        });

    test('of readiness and of a command', async () => {
        const c = await automationStore('sqlite');
        const floods: ReturnType<typeof flood>['sent'][] = [];
        await playDevice(c, () => {
            const { sent, response } = flood();
            floods.push(sent);
            return response;
        });
        const { tunnel } = (
            c.server.automationRunner as unknown as {
                services: { tunnel: BackendDaemonTunnel };
            }
        ).services;
        const device = await readinessOfDevice(c.store, tunnel, {
            teamId: c.org.id,
            machineId: c.laptop.id,
            spaceId: c.space.id,
        });
        expect(device.readiness.checks.find(({ id }) => id === 'online')).toMatchObject({ reason: 'no_answer' });
        expect(floods[0]!.bytes).toBeLessThanOrEqual(MAX_AUTOMATION_ANSWER_BYTES.readiness + SLACK);
        await expect(
            startAutomationChat(c.store, tunnel, (_, work) => work(), {
                machineId: c.laptop.id,
                spaceId: c.space.id,
                startId: 'one',
                prompt: 'Hi',
            })
        ).rejects.toThrow('The device did not start the chat');
        expect(floods[1]!.bytes).toBeLessThanOrEqual(MAX_AUTOMATION_ANSWER_BYTES.command + SLACK);
    });

    test('the longest report there can be fits', () => {
        const long = '\u0001'.repeat(4000);
        const report = reportOf('atr_1', {
            result: long,
            error: long,
            steps: Array.from({ length: 30 }, (_, index) => ({
                stepId: `step-${index}`,
                kind: 'agent',
                name: '\u0001'.repeat(200),
                state: 'succeeded',
                attempts: 1,
                result: long,
                error: long,
            })),
            wait: {
                since: 1,
                text: long,
                question: {
                    questionId: 'q',
                    title: long,
                    questions: Array.from({ length: 20 }, () => ({
                        prompt: long,
                        options: Array.from({ length: 20 }, () => '\u0001'.repeat(200)),
                    })),
                },
            },
        });
        expect(Buffer.byteLength(JSON.stringify({ taken: true, report }))).toBeLessThan(
            MAX_AUTOMATION_ANSWER_BYTES.taken
        );
    });
});

describe('many runs at one moment', () => {
    test('go to a device a few at a time, and one that never left ends on time though others hang', async () => {
        const c = await automationStore('sqlite');
        const ids: string[] = [];
        for (let index = 0; index < 12; index++) {
            const { id } = await c.create({ name: `Upkeep ${index}` });
            ids.push((await c.startRun(id)).id);
        }
        await c.settle();
        let isHanging = true;
        let open = 0;
        let most = 0;
        const d = await playDevice(c, async (rest, body, signal) => {
            if (rest.endsWith('progress')) return holding(body, signal);
            if (rest.endsWith('start')) return { taken: true, report: reportOf(body.runId) };
            if (!rest.endsWith('readiness')) return never();
            most = Math.max(most, ++open);
            await waitFor(() => !isHanging, 'the device to answer', 10_000);
            open--;
            return ready;
        });
        const due = () => c.store.db.write(tx => tx.execute('UPDATE automation_runs SET "nextTryAt"=0'));
        await due();
        d.wake();
        await waitFor(() => open === 4, 'the first starts');
        await sleep(50);
        expect(most).toBe(4);
        c.clock.now += 2 * HOUR;
        d.wake();
        await waitFor(async () => (await c.runs('?filter=finished')).length === 8, 'the end of those that never left');
        expect((await c.runs('?filter=finished')).every(({ failure }) => failure === 'device_not_ready')).toBe(true);
        isHanging = false;
        await waitFor(async () => (await c.runs('?filter=finished')).length === 12, 'the others');
    });

    test('all start when the device answers', async () => {
        const c = await automationStore('sqlite');
        for (let index = 0; index < 12; index++) await c.startRun((await c.create({ name: `Upkeep ${index}` })).id);
        await c.settle();
        const d = await playDevice(c, async (rest, body, signal) => {
            if (rest.endsWith('progress')) return holding(body, signal);
            return rest.endsWith('start') ? { taken: true, report: reportOf(body.runId) } : ready;
        });
        await c.store.db.write(tx => tx.execute('UPDATE automation_runs SET "nextTryAt"=0'));
        d.wake();
        await waitFor(async () => (await c.runs()).every(({ state }) => state === 'running'), 'all to work');
        expect(d.asked('start')).toHaveLength(12);
    });

    test('a place goes to who waited longest', async () => {
        const turns = new Turns(1);
        const order: number[] = [];
        const first = await turns.take('a');
        const others = [1, 2, 3].map(async each => {
            const giveBack = await turns.take('a');
            order.push(each);
            giveBack();
        });
        expect(turns.isWaitedFor('a')).toBe(true);
        (await turns.take('b'))();
        first();
        first();
        await Promise.all(others);
        expect(order).toEqual([1, 2, 3]);
        expect(turns.isWaitedFor('a')).toBe(false);
    });
});

for (const dialect of DIALECTS)
    test(`${dialect}: a report that cannot be read leaves a note on its run and holds up no other`, async () => {
        const c = await automationStore(dialect);
        const { id } = await c.create();
        const [bad, good] = [await c.startRun(id), await c.startRun(id)];
        await c.settle();
        for (const run of [bad, good]) await c.take(run.id);
        const broken = reportOf(bad.id, { seq: 4, state: 'levitating' });
        let answer: unknown[] = [
            broken,
            reportOf(good.id, { state: 'succeeded', result: 'Done', colour: 'blue' }),
            { seq: 'x' },
            null,
        ];
        const d = await playDevice(c, async (_, body: Asked, signal) => {
            const news = answer.filter(each => {
                const report = each as AutomationRunReport | null;
                const asked = body.runs.find(({ runId }) => runId === report?.runId);
                return !report?.runId || (asked && asked.after < report.seq);
            });
            if (news.some(each => (each as AutomationRunReport | null)?.runId)) return { reports: news, unknown: [7] };
            return holding(body, signal);
        });
        d.wake();
        await waitFor(async () => (await read(c, good.id)).state === 'succeeded', 'the good one');
        expect(await read(c, good.id)).toMatchObject({ result: 'Done' });
        expect((await c.rows('SELECT report FROM automation_runs WHERE id=$1', [good.id]))[0].report).not.toContain(
            'colour'
        );
        expect(await read(c, bad.id)).toMatchObject({ state: 'preparing', note: 'report_unreadable' });
        // The same one is not asked for again.
        const before = d.asked('progress').length;
        await sleep(300);
        expect(d.asked('progress').length - before).toBeLessThanOrEqual(1);
        answer = [reportOf(bad.id, { seq: 5 })];
        await waitFor(async () => (await read(c, bad.id)).state === 'running', 'the next report');
        expect((await read(c, bad.id)).note).toBeUndefined();
    });

test('a start whose report cannot be read is a start, and a report about another run is none', async () => {
    const c = await automationStore('sqlite');
    const { id } = await c.create();
    const runs = [await c.startRun(id), await c.startRun(id)];
    await c.settle();
    const d = await playDevice(c, async (rest, body, signal) => {
        if (rest.endsWith('progress')) return holding(body, signal);
        if (!rest.endsWith('start')) return ready;
        const other = runs.find(run => run.id !== body.runId)!;
        return { taken: true, report: reportOf(other.id, { state: 'succeeded' }) };
    });
    await c.store.db.write(tx => tx.execute('UPDATE automation_runs SET "nextTryAt"=0'));
    d.wake();
    await waitFor(async () => (await c.runs()).every(({ note }) => note === 'report_unreadable'), 'both');
    expect((await c.runs()).map(({ state }) => state)).toEqual(['preparing', 'preparing']);
    expect(d.asked('start')).toHaveLength(2);
});

test('too many requests are told apart from a device that does not answer', async () => {
    const c = await automationStore('sqlite');
    const run = await c.startRun((await c.create()).id);
    await c.settle();
    const { TooManyTunnelRequests } = await import('../src/backend/errors');
    const fails = { how: new TooManyTunnelRequests() as Error };
    let isReady = false;
    const d = await playDevice(c, rest => (isReady && rest.endsWith('readiness') ? ready : Promise.reject(fails.how)), {
        noAnswerMs: 20,
        notReadyMs: 20,
    });
    const again = async (text: string) => {
        await c.store.db.write(tx => tx.execute('UPDATE automation_runs SET "nextTryAt"=0'));
        d.wake();
        await waitFor(async () => (await read(c, run.id)).wait?.text === text, text);
    };
    await again('The device is busy with other requests');
    fails.how = new Error('closed');
    await again('The device did not answer');
    // The same for the start itself, after the device said that it is ready.
    for (const [error, text] of [
        [new TooManyTunnelRequests(), 'The device is busy with other requests'],
        [new Error('closed'), 'The device did not answer'],
    ] as const) {
        isReady = true;
        fails.how = error;
        await again(text);
    }
});
