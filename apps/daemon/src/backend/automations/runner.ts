import { randomUUID } from 'node:crypto';
import {
    AUTOMATION_REASON_TEXT,
    AUTOMATION_START_WINDOW_MS,
    type AutomationAuthor,
    type AutomationDevice,
    type AutomationDocument,
    type AutomationRunListItem,
    type AutomationRunTaken,
    flattenAutomationSteps,
    isTerminalAutomationRunState,
    MAX_AUTOMATION_PROGRESS_WAIT_MS,
    MAX_PARALLEL_AUTOMATION_RUNS,
} from '@clowdy/protocol';

import { automationActor, deviceOpenness } from '../automationDevices/access';
import { readinessOfDevice } from '../automationDevices/readiness';
import { prepareSpace } from '../automationDevices/start';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { findActiveMachine } from '../machines/access';
import { automationOf, type BackendAutomationStore, versionOf } from './automations';
import { type DeviceRuns, NoAnswer, NoPlace, type Progress, type Taken } from './deviceRuns';
import { placesOf, roleIdsOf, shown } from './places';
import { refusal } from './refusal';
import { type BackendAutomationRuns, changeRun, failRun, type RunRow, runById, takeNewestVersion } from './runs';
import { Turns } from './turns';

import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';
import type { BackendDaemonTunnel } from '../workspace/tunnel';

/** Times of the loop, shorter in tests. */
export interface AutomationRunnerTimes {
    /** How often an online device that cannot take the work yet is asked again. Each time it is asked what is missing. */
    notReadyMs: number;
    /** How soon a question that got no answer is asked again. */
    noAnswerMs: number;
    /** How often access is looked at while runs work, beside each change through the API. */
    accessMs: number;
    progressWaitMs: number;
    /** The shortest time between two questions about progress. News of a busy run come together in the next answer. */
    progressGapMs: number;
}

const TIMES: AutomationRunnerTimes = {
    notReadyMs: 60_000,
    noAnswerMs: 5_000,
    accessMs: 30_000,
    progressWaitMs: MAX_AUTOMATION_PROGRESS_WAIT_MS - 5_000,
    progressGapMs: 250,
};
const CLEAN_UP_MS = 60 * 60_000;
const MAX_SLEEP_MS = 10 * 60_000;
/** Starts that are on their way to one device at once. The others wait here and hold no request open. */
const PARALLEL_STARTS = 4;
/** Questions about progress one device holds at once, each for another Space. With more Spaces than that they take turns. */
const PARALLEL_WATCHES = 8;
const SHORT_WATCH_MS = 2_000;
const LONGEST_PAUSE_MS = 60_000;
/** Between two steps of the cleanup, for the writes of others. */
const CLEAN_UP_PAUSE_MS = 20;

interface Services {
    store: BackendStore;
    tunnel: BackendDaemonTunnel;
    withEnsureLock: <T>(key: string, work: () => Promise<T>) => Promise<T>;
    automations: BackendAutomationStore;
    runs: BackendAutomationRuns;
    device: DeviceRuns;
}

interface Watch {
    abort: AbortController;
    /** The runs it asked about, to see when there are others. */
    asked: string;
    /** How many answers in a row brought nothing. */
    idle: number;
    /** The number of the last report of a run that could not be read, so the same one is not asked for again. */
    unread: Map<string, number>;
}

/**
 * Starts automations and follows their runs. Everything it knows is in the database, so it goes on after a stop of Cloud, at any point: what it holds in memory is only
 * which questions are on their way. There is one loop, which sleeps until the nearest time anything has to happen, and one process for a database.
 */
export class BackendAutomationRunner {
    private readonly times: AutomationRunnerTimes;
    private timer?: ReturnType<typeof setTimeout>;
    private running?: Promise<void>;
    private again = false;
    private readonly ending = new AbortController();
    private stopped = true;
    private cleanedUpAt = 0;
    /** The time of the last look. Before the first one the clock may have changed unseen. */
    private lookedAt = Number.POSITIVE_INFINITY;
    private isCleaning = false;
    /** Runs a start or a retry of which is on its way. */
    private readonly busy = new Set<string>();
    /** How many starts are on their way, by device. */
    private readonly starting = new Map<string, number>();
    private readonly turns = new Turns(PARALLEL_WATCHES);
    private readonly watches = new Map<string, Watch>();
    private readonly stopping = new Set<string>();
    private readonly stopAgainAt = new Map<string, number>();
    /** How many times in a row a device did not take all of its stops. */
    private readonly stopFailures = new Map<string, number>();
    private readonly work = new Set<Promise<unknown>>();

    constructor(
        private readonly services: Services,
        times: Partial<AutomationRunnerTimes> = {},
        private readonly now: () => number = Date.now
    ) {
        this.times = { ...TIMES, ...times };
    }

    start(): void {
        this.stopped = false;
        this.services.tunnel.onReady = machineId => this.deviceReady(machineId);
        this.wake();
    }

    async stop(): Promise<void> {
        this.stopped = true;
        clearTimeout(this.timer);
        this.ending.abort();
        this.turns.close();
        for (const { abort } of this.watches.values()) abort.abort();
        await this.running;
        await Promise.allSettled([...this.work]);
    }

    /** Something changed: look now. Cheap to call, also many times at once. */
    wake(): void {
        if (this.stopped) return;
        if (this.running) {
            this.again = true;
            return;
        }
        clearTimeout(this.timer);
        this.running = this.loop().finally(() => {
            this.running = undefined;
        });
    }

    private deviceReady(machineId: string): void {
        this.stopAgainAt.delete(machineId);
        this.keepWorking(
            this.services.store.db
                .write(tx =>
                    tx.execute(
                        `UPDATE automation_runs SET "nextTryAt"=$2 WHERE "machineId"=$1 AND "finishedAt" IS NULL AND state='waiting_device'`,
                        [machineId, this.now()]
                    )
                )
                .then(() => this.wake())
        );
    }

    private keepWorking(work: Promise<unknown>): void {
        const settled = work
            .catch(error => {
                if (!this.stopped)
                    console.error('Automation work failed', error instanceof Error ? error.name : 'unknown');
            })
            .finally(() => this.work.delete(settled));
        this.work.add(settled);
    }

    private async loop(): Promise<void> {
        let sleep = this.times.noAnswerMs;
        do {
            this.again = false;
            try {
                sleep = await this.tick();
            } catch (error) {
                if (this.stopped) return;
                console.error('The automation loop failed', error instanceof Error ? error.name : 'unknown');
                sleep = this.times.noAnswerMs;
            }
        } while (this.again && !this.stopped);
        if (this.stopped) return;
        this.timer = setTimeout(() => this.wake(), Math.min(MAX_SLEEP_MS, Math.max(1, sleep)));
        this.timer.unref?.();
    }

    /** One look at everything. Answers how long nothing more has to happen. */
    private async tick(): Promise<number> {
        const { store, runs } = this.services;
        const { db } = store;
        let least = 0;
        await this.watchClock();
        for (const id of await db.read(tx => runs.dueAutomations(tx))) {
            if (this.stopped) return 0;
            // Each in a transaction of its own, so one that cannot be read stops no other.
            await db
                .write(tx => runs.fireSchedules(tx, id))
                .catch(error => {
                    console.error('A schedule failed', error instanceof Error ? error.name : 'unknown');
                    least = this.times.noAnswerMs;
                });
        }
        await this.endLostRuns();

        const now = this.now();
        if (now - this.cleanedUpAt >= CLEAN_UP_MS && !this.isCleaning) {
            this.cleanedUpAt = now;
            this.keepWorking(this.cleanUp());
        }
        const { tries, open, stops, nextAt } = await db.read(async tx => ({
            tries: await queryAll<Pick<RunRow, 'id' | 'machineId' | 'nextTryAt' | 'startUntil' | 'sentAt'>>(
                tx,
                `SELECT id, "machineId", "nextTryAt", "startUntil", "sentAt" FROM automation_runs WHERE "finishedAt" IS NULL AND state='waiting_device' ORDER BY "nextTryAt", position`
            ),
            open: await queryAll<Pick<RunRow, 'machineId' | 'spaceId'>>(
                tx,
                'SELECT DISTINCT "machineId", "spaceId" FROM automation_runs WHERE "finishedAt" IS NULL AND "takenAt" IS NOT NULL'
            ),
            stops: await queryAll<{ machineId: string }>(tx, 'SELECT DISTINCT "machineId" FROM automation_stops'),
            nextAt: await queryOne<{ at: number | null }>(tx, 'SELECT MIN("nextAt") AS at FROM automation_schedules'),
        }));
        if (this.stopped) return 0;
        for (const { machineId } of stops) this.sendStops(machineId);
        // A start that no device has heard of ends on time, also while others keep its device busy.
        const isOver = (run: (typeof tries)[number]) => run.sentAt === null && (run.startUntil ?? 0) <= now;
        const isFull = (machineId: string) => (this.starting.get(machineId) ?? 0) >= PARALLEL_STARTS;
        for (const run of tries)
            if (!this.busy.has(run.id) && (isOver(run) || ((run.nextTryAt ?? 0) <= now && !isFull(run.machineId))))
                this.hold(run.id, run.machineId);
        for (const { machineId, spaceId } of open) this.watch(machineId, spaceId);

        const times = [
            ...(nextAt?.at == null ? [] : [nextAt.at]),
            ...tries
                .filter(({ id }) => !this.busy.has(id))
                .flatMap(run => {
                    if (!isFull(run.machineId)) return [run.nextTryAt ?? now];
                    // The next place that gets free wakes the loop.
                    return run.sentAt === null ? [run.startUntil ?? now] : [];
                }),
            ...(open.length > 0 ? [now + this.times.accessMs] : []),
            ...this.stopAgainAt.values(),
            this.cleanedUpAt + CLEAN_UP_MS,
        ];
        return Math.max(least, Math.min(...times) - this.now());
    }

    /** Tries one start at a time for a run. One that failed in a way nobody expected is tried again after a pause, as any other. */
    private hold(id: string, machineId: string): void {
        this.busy.add(id);
        this.starting.set(machineId, (this.starting.get(machineId) ?? 0) + 1);
        const attempt = async () => {
            try {
                await this.tryStart(id);
            } catch (error) {
                if (!this.stopped)
                    console.error(
                        'An automation could not be started',
                        error instanceof Error ? error.name : 'unknown'
                    );
                await this.pause(this.times.noAnswerMs);
                await this.postpone(id, { text: 'The run could not be started' });
            } finally {
                this.busy.delete(id);
                const left = this.starting.get(machineId)! - 1;
                if (left > 0) this.starting.set(machineId, left);
                else this.starting.delete(machineId);
                this.wake();
            }
        };
        this.keepWorking(attempt());
    }

    /** Sees that the clock of Cloud went back, and then lets nothing wait for a time that only the old clock would have reached. */
    private async watchClock(): Promise<void> {
        const now = this.now();
        if (now < this.lookedAt) {
            await this.services.store.db.write(tx => this.services.runs.boundTimes(tx));
            this.stopAgainAt.clear();
            this.cleanedUpAt = Math.min(this.cleanedUpAt, now);
        }
        this.lookedAt = now;
    }

    private async cleanUp(): Promise<void> {
        const { store, runs } = this.services;
        this.isCleaning = true;
        try {
            while (!this.stopped && (await store.db.write(tx => runs.removeOldRuns(tx))))
                await this.pause(CLEAN_UP_PAUSE_MS);
            if (!this.stopped) await store.db.write(tx => runs.removeTheRest(tx));
        } finally {
            this.isCleaning = false;
        }
    }

    /** How long to wait after so many failures or answers without news in a row: twice as long each time. */
    private growing(times: number): number {
        return Math.min(LONGEST_PAUSE_MS, this.times.noAnswerMs * 2 ** Math.min(times - 1, 20));
    }

    /** Waits, and not past the end of the process or of what it is for. */
    private pause(ms: number, until?: AbortSignal): Promise<void> {
        const signal = until ? AbortSignal.any([this.ending.signal, until]) : this.ending.signal;
        if (signal.aborted) return Promise.resolve();
        return new Promise(resolve => {
            const done = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            signal.addEventListener('abort', done, { once: true });
        });
    }

    /* --------------------------------- Access -------------------------------- */

    /** Runs on devices, in folders or Spaces that automations may no longer use end now, and are stopped there. */
    private async endLostRuns(): Promise<void> {
        const { db } = this.services.store;
        const isLost = async (tx: BackendTransaction, run: Pick<RunRow, 'machineId' | 'spaceId' | 'folderId'>) =>
            !(await this.hasAccess(tx, run.machineId, run.spaceId, run.folderId));
        const lost = await db.read(async tx => {
            const ids: string[] = [];
            const known = new Map<string, boolean>();
            for (const run of await queryAll<Pick<RunRow, 'id' | 'machineId' | 'spaceId' | 'folderId'>>(
                tx,
                'SELECT id, "machineId", "spaceId", "folderId" FROM automation_runs WHERE "finishedAt" IS NULL AND "takenAt" IS NOT NULL'
            )) {
                const key = `${run.machineId}\0${run.spaceId}\0${run.folderId}`;
                if (!known.has(key)) known.set(key, await isLost(tx, run));
                if (known.get(key)) ids.push(run.id);
            }
            return ids;
        });
        for (const id of lost)
            await db.write(async tx => {
                const run = await runById(tx, id);
                if (run && run.finishedAt === null && (await isLost(tx, run)))
                    await failRun(tx, run, 'access_lost', NO_ACCESS, this.now());
            });
    }

    /** Whether the Organization's automations may use the device for the Space. A device whose owner only turned remote access off is away, and its access stays. */
    private async hasAccess(
        tx: BackendTransaction,
        machineId: string,
        spaceId: string,
        folderId: string | null
    ): Promise<boolean> {
        const { store } = this.services;
        const space = await queryOne<{ teamId: string }>(tx, 'SELECT "teamId" FROM spaces WHERE id=$1', [spaceId]);
        const machine = await findActiveMachine(tx, machineId);
        if (!space || !machine) return false;
        const { user } = await deviceOpenness(tx, store, space.teamId, machine);
        if (!user || !(await store.access.canUseSpace(tx, spaceId, user.userId))) return false;
        return (
            folderId === null ||
            (await queryOne(tx, 'SELECT 1 FROM space_folders WHERE id=$1 AND "spaceId"=$2', [folderId, spaceId])) !==
                null
        );
    }

    /* --------------------------------- Starts -------------------------------- */

    /** The run when it may still start, after everything that could have changed was asked again. Otherwise it has ended, or is not ours to start. */
    private async startable(tx: BackendTransaction, id: string) {
        const waiting = await runById(tx, id);
        if (!waiting || waiting.state !== 'waiting_device' || waiting.finishedAt !== null) return undefined;
        const now = this.now();
        const automation = await automationOf(tx, waiting.spaceId, waiting.automationId, { deleted: true });
        if (automation.deletedAt !== null || automation.verifiedVersion !== automation.version) {
            const why =
                automation.deletedAt === null
                    ? 'The automation waits for an admin to confirm it'
                    : 'The automation was deleted';
            await failRun(tx, waiting, 'automation_changed', why, now);
            return undefined;
        }
        const run = await takeNewestVersion(tx, waiting, automation);
        if (!(await this.hasAccess(tx, run.machineId, run.spaceId, run.folderId))) {
            await failRun(tx, run, 'access_lost', NO_ACCESS, now);
            return undefined;
        }
        if (!(await this.hasStarter(tx, run))) {
            await failRun(tx, run, 'starter_lost_access', NO_STARTER, now, 'cancelled');
            return undefined;
        }
        return run;
    }

    /** Whether the person who started the run, by hand or through an agent, may still see the Space. A schedule has nobody behind it. */
    private async hasStarter(tx: BackendTransaction, run: RunRow): Promise<boolean> {
        if (run.startedBy === null) return true;
        const { store } = this.services;
        const { userId } = JSON.parse(run.startedBy) as AutomationAuthor;
        return (await store.isActiveUser(tx, userId)) && (await store.access.canUseSpace(tx, run.spaceId, userId));
    }

    private async tryStart(id: string): Promise<void> {
        const { store, tunnel, device, withEnsureLock } = this.services;
        const run = await store.db.write(tx => this.startable(tx, id));
        if (!run || this.stopped) return;
        const { machineId, spaceId } = run;
        if (!device.isOnline(machineId)) return this.postpone(id);
        if (run.sentAt === null && this.now() >= run.startUntil!) return this.postpone(id, { text: BUSY });

        // An answer to an earlier start can be lost while the run works. Asking first takes it over without a new look at the device, which is busy with it.
        if (run.sentAt !== null) {
            try {
                const { reports, unreadable } = await device.progress(machineId, spaceId, {
                    runs: [{ runId: id, after: 0 }],
                    waitMs: 0,
                });
                const report = reports.find(({ runId }) => runId === id);
                if (report || unreadable.some(({ runId }) => runId === id))
                    return await this.taken(id, { taken: true, ...(report && { report }) });
            } catch (error) {
                return this.unanswered(id, error);
            }
        }

        const { document, names } = await store.db.read(tx => versionOf(tx, run.automationId, run.version));
        const missing = blockerOf(await this.readiness(machineId, spaceId), document);
        if (missing) return this.postpone(id, missing);

        let prepared: Awaited<ReturnType<typeof prepareSpace>>;
        try {
            prepared = await prepareSpace(store, tunnel, withEnsureLock, machineId, spaceId, run.folderId ?? undefined);
        } catch {
            return this.postpone(id, { text: 'The Space could not be prepared on the device' });
        }

        // Written down before it leaves: whatever happens from here on, Cloud knows that the device may have the run.
        const sent = await store.db.write(async tx => {
            const current = await this.startable(tx, id);
            const validMs = Math.min(AUTOMATION_START_WINDOW_MS, (current?.startUntil ?? 0) - this.now());
            if (!current || validMs <= 0) return undefined;
            // Saved while the device was being asked: that version may need another device, so everything is asked again.
            if (current.version !== run.version) return 'changed' as const;
            await changeRun(tx, current, { sentAt: current.sentAt ?? this.now() });
            const places = await placesOf(tx, store, spaceId);
            // Says it again in the words the tunnel will ask for, so a start never leaves for an access that is not there.
            await automationActor(tx, store, machineId, spaceId);
            return { validMs, document: shown(document, places, names) };
        });
        if (sent === 'changed') return;
        if (!sent) return this.postpone(id, { text: 'The device needed too long to prepare the Space' });
        let answer: Taken;
        try {
            answer = await device.start(machineId, spaceId, {
                runId: id,
                projectId: prepared.projectId,
                ...(prepared.folder && { folderId: prepared.folder }),
                document: sent.document,
                roleIds: roleIdsOf(document),
                subject: run.automationId,
                trigger: {
                    type: run.triggerType,
                    firedAt: run.plannedAt,
                    ...(run.startedBy && { actor: (JSON.parse(run.startedBy) as AutomationAuthor).name }),
                },
                validMs: sent.validMs,
            });
        } catch (error) {
            return this.unanswered(id, error);
        }
        return this.taken(id, answer);
    }

    /** What to do with a run after a question to its device that brought no answer. */
    private unanswered(id: string, error: unknown): Promise<void> {
        if (!(error instanceof NoAnswer)) throw error;
        return this.postpone(id, {
            text: error instanceof NoPlace ? BUSY : AUTOMATION_REASON_TEXT.no_answer,
            soon: true,
        });
    }

    private async taken(id: string, answer: Taken): Promise<void> {
        if (!answer.taken && answer.later) return this.postpone(id, { text: REFUSED[answer.reason] });
        await this.services.store.db.write(async tx => {
            const run = await runById(tx, id);
            // Cancelled or given up while the start was on its way: its stop is already written down.
            if (!run || run.finishedAt !== null || run.takenAt !== null) return;
            if (!answer.taken) return failRun(tx, run, 'start_refused', REFUSED[answer.reason], this.now());
            await changeRun(tx, run, {
                takenAt: this.now(),
                state: 'preparing',
                waitSince: null,
                waitReason: null,
                waitText: null,
                startUntil: null,
                nextTryAt: null,
            });
            if (answer.report) await this.services.runs.report(tx, run.machineId, answer.report);
            else await this.services.runs.unreadable(tx, run.machineId, id);
        });
    }

    /** Tries again later, or gives up when the hour is over. `text` says what a device that is there does not have. One that is away needs no more words. */
    private async postpone(id: string, { text, soon = false }: { text?: string; soon?: boolean } = {}): Promise<void> {
        if (this.stopped) return;
        await this.services.store.db.write(async tx => {
            const run = await runById(tx, id);
            if (!run || run.state !== 'waiting_device' || run.finishedAt !== null) return;
            const now = this.now();
            // A device that is away says itself when it is back. One that is back already may have said so before this was written.
            const isAway = !this.services.device.isOnline(run.machineId);
            const reason = isAway || text === undefined ? 'device_offline' : 'device_not_ready';
            const waitText = reason === 'device_offline' ? null : text!;
            if (now >= run.startUntil!)
                return failRun(
                    tx,
                    run,
                    reason,
                    reason === 'device_offline' ? 'The device was offline when the run had to start' : text!,
                    now
                );
            let wait = MAX_SLEEP_MS;
            if (!isAway) wait = soon || text === undefined ? this.times.noAnswerMs : this.times.notReadyMs;
            const nextTryAt = Math.min(now + wait, run.startUntil!);
            // The same reason again is no news for anybody who reads the run.
            if (run.waitReason === reason && run.waitText === waitText)
                await tx.execute('UPDATE automation_runs SET "nextTryAt"=$2 WHERE id=$1', [id, nextTryAt]);
            else await changeRun(tx, run, { waitReason: reason, waitText, nextTryAt });
        });
    }

    private async readiness(machineId: string, spaceId: string): Promise<AutomationDevice> {
        const { store, tunnel } = this.services;
        const space = await store.db.read(tx =>
            queryOne<{ teamId: string }>(tx, 'SELECT "teamId" FROM spaces WHERE id=$1', [spaceId])
        );
        if (!space) throw new BackendError('not_found', 'Space not found');
        return readinessOfDevice(store, tunnel, { teamId: space.teamId, machineId, spaceId });
    }

    /* -------------------------------- Progress ------------------------------- */

    /** Keeps one question about progress open at a device for the runs of a Space. The device holds it until there is something new. */
    private watch(machineId: string, spaceId: string): void {
        const key = `${machineId}\0${spaceId}`;
        const watch = this.watches.get(key);
        if (watch) {
            this.keepWorking(
                this.openRuns(machineId, spaceId).then(runs => {
                    if (runs.map(({ id }) => id).join() !== watch.asked) watch.abort.abort();
                })
            );
            return;
        }
        if (!this.services.device.isOnline(machineId)) return;
        const own: Watch = { abort: new AbortController(), asked: '', idle: 0, unread: new Map() };
        this.watches.set(key, own);
        this.keepWorking(
            this.follow(machineId, spaceId, own).finally(() => {
                this.watches.delete(key);
            })
        );
    }

    private openRuns(machineId: string, spaceId: string) {
        return this.services.store.db.read(async tx =>
            (
                await queryAll<Pick<RunRow, 'id' | 'deviceSeq'>>(
                    tx,
                    `SELECT id, "deviceSeq" FROM automation_runs
                     WHERE "machineId"=$1 AND "spaceId"=$2 AND "finishedAt" IS NULL AND "takenAt" IS NOT NULL ORDER BY position LIMIT 600`,
                    [machineId, spaceId]
                )
            ).filter(({ id }) => !this.busy.has(id))
        );
    }

    private async follow(machineId: string, spaceId: string, watch: Watch): Promise<void> {
        const { device } = this.services;
        while (!this.stopped && device.isOnline(machineId)) {
            const giveBack = await this.turns.take(machineId);
            let pause: number;
            try {
                if (this.stopped || !device.isOnline(machineId)) return;
                const open = await this.openRuns(machineId, spaceId);
                if (open.length === 0) return;
                watch.asked = open.map(({ id }) => id).join();
                watch.abort = new AbortController();
                pause = await this.askProgress(machineId, spaceId, open, watch);
            } finally {
                giveBack();
            }
            await this.pause(pause, watch.abort.signal);
        }
    }

    /** One question about progress. Answers how long to wait before the next one. */
    private async askProgress(
        machineId: string,
        spaceId: string,
        open: Pick<RunRow, 'id' | 'deviceSeq'>[],
        watch: Watch
    ): Promise<number> {
        const after = new Map(open.map(({ id, deviceSeq }) => [id, Math.max(deviceSeq, watch.unread.get(id) ?? 0)]));
        const waitMs = this.turns.isWaitedFor(machineId)
            ? Math.min(SHORT_WATCH_MS, this.times.progressWaitMs)
            : this.times.progressWaitMs;
        const askedAt = performance.now();
        let answer: Progress;
        try {
            answer = await this.services.device.progress(
                machineId,
                spaceId,
                { runs: [...after].map(([runId, seq]) => ({ runId, after: seq })), waitMs },
                watch.abort.signal
            );
        } catch (error) {
            if (!(error instanceof NoAnswer)) throw error;
            if (watch.abort.signal.aborted) return 0;
            // Access may be what ended it.
            this.wake();
            return this.growing(++watch.idle);
        }
        if (await this.takeProgress(machineId, spaceId, answer, after, watch)) {
            watch.idle = 0;
            return this.times.progressGapMs;
        }
        // A device that has nothing to say waits before it says so. One that answers at once would be asked again at once, for ever.
        if (performance.now() - askedAt >= waitMs * 0.8) {
            watch.idle = 0;
            return 0;
        }
        return this.growing(++watch.idle);
    }

    /** Writes down what is new in an answer, and nothing when nothing is. Answers whether anything was. */
    private async takeProgress(
        machineId: string,
        spaceId: string,
        answer: Progress,
        after: ReadonlyMap<string, number>,
        watch: Watch
    ): Promise<boolean> {
        const { store, runs } = this.services;
        const isNew = ({ runId, seq }: { runId: string; seq?: number }) =>
            after.has(runId) && (seq ?? Number.MAX_SAFE_INTEGER) > after.get(runId)!;
        const reports = answer.reports.filter(isNew);
        const unreadable = answer.unreadable.filter(each => isNew(each) && !watch.unread.has(each.runId));
        const unknown = answer.unknown.filter(id => after.has(id) && !this.busy.has(id));
        for (const { runId, seq } of answer.unreadable)
            if (after.has(runId)) watch.unread.set(runId, Math.max(after.get(runId)!, seq ?? 0));
        if (reports.length + unreadable.length + unknown.length === 0) return false;
        let isAnyNew = unreadable.length > 0;
        let hasEnded = false;
        await store.db.write(async tx => {
            for (const report of reports) {
                if (!(await this.belongs(tx, report.runId, spaceId))) continue;
                const counted = await runs.report(tx, machineId, report);
                if (counted) watch.unread.delete(report.runId);
                isAnyNew ||= counted;
                hasEnded ||= counted && isTerminalAutomationRunState(report.state);
            }
            for (const { runId } of unreadable)
                if (await this.belongs(tx, runId, spaceId)) await runs.unreadable(tx, machineId, runId);
            for (const id of unknown) {
                const run = await runById(tx, id);
                if (run?.machineId !== machineId || run.finishedAt !== null || run.takenAt === null) continue;
                await failRun(tx, run, 'run_lost', 'The device no longer knows the run', this.now());
                isAnyNew = true;
                hasEnded = true;
            }
        });
        if (hasEnded) this.wake();
        return isAnyNew;
    }

    private async belongs(tx: BackendTransaction, id: string, spaceId: string): Promise<boolean> {
        return (await runById(tx, id))?.spaceId === spaceId;
    }

    /* ---------------------------------- Stops --------------------------------- */

    /** Tells a device everything it has to stop. Each is kept until the device has said that it wrote it down. */
    private sendStops(machineId: string): void {
        const { store, device } = this.services;
        if (this.stopping.has(machineId) || !device.isOnline(machineId)) return;
        if ((this.stopAgainAt.get(machineId) ?? 0) > this.now()) return;
        this.stopping.add(machineId);
        this.stopAgainAt.delete(machineId);
        const send = async () => {
            const stops = await store.db.read(tx =>
                queryAll<{ runId: string; reason: string; requestedAt: number }>(
                    tx,
                    'SELECT "runId", reason, "requestedAt" FROM automation_stops WHERE "machineId"=$1 ORDER BY "requestedAt" LIMIT 600',
                    [machineId]
                )
            );
            if (stops.length === 0) return;
            const again = () => {
                const failures = (this.stopFailures.get(machineId) ?? 0) + 1;
                this.stopFailures.set(machineId, failures);
                this.stopAgainAt.set(machineId, this.now() + this.growing(failures));
            };
            try {
                const stopped = new Set(
                    await device.stop(machineId, { runs: stops.map(({ runId, reason }) => ({ runId, reason })) })
                );
                if (stopped.size === 0) return again();
                await store.db.write(async tx => {
                    // One asked for again meanwhile has a later time, and goes out once more.
                    for (const { runId, requestedAt } of stops)
                        if (stopped.has(runId))
                            await tx.execute('DELETE FROM automation_stops WHERE "runId"=$1 AND "requestedAt"=$2', [
                                runId,
                                requestedAt,
                            ]);
                });
                if (stops.every(({ runId }) => stopped.has(runId))) this.stopFailures.delete(machineId);
                else again();
            } catch (error) {
                if (!(error instanceof NoAnswer)) throw error;
                again();
            }
        };
        this.keepWorking(
            send().finally(() => {
                this.stopping.delete(machineId);
                this.wake();
            })
        );
    }

    /* ---------------------------------- Retry --------------------------------- */

    /**
     * Goes on with a failed run on its device. `authorize` is asked in each transaction. From the moment the device is asked the run is open again in Cloud, one number behind, so
     * when the answer is lost the next question about progress brings what really happened.
     */
    async retry(
        authorize: (tx: BackendTransaction) => Promise<unknown>,
        spaceId: string,
        id: string,
        key: string = randomUUID()
    ): Promise<AutomationRunListItem> {
        const { store, runs, device, automations } = this.services;
        const item = async (tx: BackendTransaction) => runs.item(tx, (await runById(tx, id))!);
        if (this.busy.has(id)) throw refusal('run_state', 'The run is already being retried');
        this.busy.add(id);
        try {
            const before = await store.db.write(async tx => {
                await authorize(tx);
                const run = await runs.require(tx, spaceId, id);
                if (run.retryKey === key) return undefined;
                if (run.state !== 'failed' || run.takenAt === null || run.failure !== null)
                    throw refusal('run_state', 'Only a run that failed on its device can be retried');
                await automations.assertReady(tx, await automationOf(tx, spaceId, run.automationId));
                if (!(await this.hasAccess(tx, run.machineId, spaceId, run.folderId)))
                    throw refusal('place_missing', NO_ACCESS);
                if (!device.isOnline(run.machineId)) throw refusal('device_offline', 'The device is offline');
                const { n } = (await queryOne<{ n: number }>(
                    tx,
                    `SELECT COUNT(*) AS n FROM automation_runs WHERE "automationId"=$1 AND "finishedAt" IS NULL AND state<>'queued'`,
                    [run.automationId]
                ))!;
                if (n >= MAX_PARALLEL_AUTOMATION_RUNS)
                    throw refusal('run_state', `${MAX_PARALLEL_AUTOMATION_RUNS} runs of this automation already work`);
                await changeRun(tx, run, {
                    state: 'retrying',
                    finishedAt: null,
                    deviceSeq: Math.max(0, run.deviceSeq - 1),
                    retryKey: key,
                });
                return run;
            });
            if (!before) return await store.db.read(item);
            let answer: Taken | undefined;
            try {
                answer = await device.retry(before.machineId, spaceId, { runId: id });
            } catch (error) {
                if (!(error instanceof NoAnswer)) throw error;
            }
            return await store.db
                .write(async tx => {
                    const run = (await runById(tx, id))!;
                    if (answer?.taken && answer.report) await runs.report(tx, run.machineId, answer.report);
                    else if (answer?.taken) await runs.unreadable(tx, run.machineId, id);
                    else if (answer && run.finishedAt === null)
                        await changeRun(tx, run, {
                            state: before.state,
                            finishedAt: before.finishedAt,
                            deviceSeq: before.deviceSeq,
                            retryKey: before.retryKey,
                        });
                    if (answer && !answer.taken) return undefined;
                    return item(tx);
                })
                .then(result => {
                    if (result) return result;
                    throw refusal('device_not_ready', 'The device did not take the run again');
                });
        } finally {
            this.busy.delete(id);
            this.wake();
        }
    }
}

const NO_ACCESS = 'Automations may no longer use the device, the folder or the Space';
const NO_STARTER = 'The person who started the run has no access to the Space any more';
const BUSY = 'The device is busy with other requests';

const REFUSED: Record<Extract<AutomationRunTaken, { taken: false }>['reason'], string> = {
    stopped: 'The run was stopped on the device before it began',
    expired: 'The start came too late',
    invalid: 'The device does not understand this automation',
    busy: 'The device takes no work now',
    not_found: 'The device does not have the Space',
    failed: 'The device could not start the run',
};

/**
 * What keeps a device from doing this automation now. Only a clear no does: an agent that cannot say whether it is signed in may well work. Pushing and opening pull requests
 * matter only to an automation that ends with one, and agents only to one that has any.
 */
export function blockerOf(
    { readiness }: AutomationDevice,
    { work, flow }: Pick<AutomationDocument, 'work' | 'flow'>
): { text?: string; soon?: boolean } | undefined {
    const opens = work?.result === 'pull request' || work?.result === 'merge';
    const pushes = opens || work?.result === 'push';
    const hasAgents = flattenAutomationSteps(flow).some(({ kind }) => kind === 'agent');
    for (const check of readiness.checks) {
        if (check.id === 'agents' && !hasAgents) continue;
        if (check.answer !== 'no') {
            // It was not asked, because too much was being asked of it.
            if (check.id === 'online' && check.reason === 'not_checked') return { text: BUSY, soon: true };
            if (check.reason === 'no_answer' || check.reason === 'not_checked')
                return { text: AUTOMATION_REASON_TEXT[check.reason] };
            continue;
        }
        if (check.reason === 'offline') return {};
        if (check.reason === 'push_denied' && !pushes) continue;
        if (!opens && (check.reason === 'pull_requests_signed_out' || check.reason === 'pull_requests_unsupported'))
            continue;
        const text = AUTOMATION_REASON_TEXT[check.reason];
        return { text: check.subject ? `${text}: ${check.subject}` : text };
    }
    return undefined;
}
