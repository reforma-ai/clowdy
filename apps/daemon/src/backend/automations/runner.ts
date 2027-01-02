import { createHash, randomUUID } from 'node:crypto';
import {
    AUTOMATION_REASON_TEXT,
    AUTOMATION_START_WINDOW_MS,
    type AutomationAnswer,
    type AutomationAuthor,
    type AutomationDevice,
    type AutomationDocument,
    type AutomationGitAccess,
    type AutomationReason,
    type AutomationRunListItem,
    type AutomationRunTaken,
    type AutomationTaskConditions,
    automationCheckoutSchema,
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
import { GitHubRefused } from '../githubRefusal';
import { findActiveMachine } from '../machines/access';
import { type AnswerRow, answerById, dropAnswer, settleAnswer } from './answers';
import { automationOf, type BackendAutomationStore, versionOf } from './automations';
import { recallRun, runsToRecall } from './calls';
import { type DeviceRuns, NoAnswer, NoPlace, type Progress, type Taken } from './deviceRuns';
import { placesOf, roleIdsOf, shown } from './places';
import { refusal } from './refusal';
import {
    type BackendAutomationRuns,
    changeRun,
    failRun,
    isInChatOfOutsider,
    type RunEvent,
    type RunRow,
    runById,
    takeNewestVersion,
} from './runs';
import { Turns } from './turns';

import type { IntegrationCheckout } from '@clowdy/integrations';
import type { OrganizationGit } from '../automationDevices/organizationGit';
import type { BackendTransaction } from '../database';
import type { IntegrationEvents } from '../integrations/events';
import type { BackendPush } from '../push/service';
import type { BackendStore } from '../store';
import type { BackendDaemonTunnel } from '../workspace/tunnel';
import type { AutomationEventStarts } from './eventStarts';
import type { BackendAutomationWaiting } from './waiting';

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

/** What is "the same" on the device: the automation, and what the run is about when that is something. Its ID can be longer than a subject may be. */
const subjectOf = ({ automationId, subjectKey }: Pick<RunRow, 'automationId' | 'subjectKey'>) =>
    subjectKey === null
        ? automationId
        : `${automationId}:${createHash('sha256').update(subjectKey).digest('base64url').slice(0, 22)}`;

/** What an agent reads of an event. The place of the subject stays here, where the reply is posted. */
const eventForDevice = (
    { shown: { service, on, by, text, subject } }: RunEvent,
    { outsider }: Pick<RunRow, 'outsider'>
) => ({
    service,
    on,
    ...(by && { by }),
    ...(outsider && { outsider: true as const }),
    title: subject.title,
    ...(subject.url && { url: subject.url }),
    ...(text && { text }),
});

/** The default branch is changed by whoever may merge. Cloud sees to that at each push through its connection, and the Git of a device is not asked to. */
const checkoutForDevice = (
    { ref, commit, base, branch, isDefault, isForeign }: IntegrationCheckout,
    git: AutomationGitAccess | undefined
) =>
    automationCheckoutSchema.safeParse({
        ref,
        commit,
        base,
        ...(branch && !(isDefault && git !== 'organization') && { branch }),
        ...(isForeign && { isForeign }),
    });

interface Services {
    store: BackendStore;
    tunnel: BackendDaemonTunnel;
    withEnsureLock: <T>(key: string, work: () => Promise<T>) => Promise<T>;
    automations: BackendAutomationStore;
    runs: BackendAutomationRuns;
    waiting: BackendAutomationWaiting;
    device: DeviceRuns;
    events: IntegrationEvents;
    eventStarts: AutomationEventStarts;
    organizationGit: OrganizationGit;
    push: Pick<BackendPush, 'sendRun' | 'removeRun'>;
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
    /** Runs an answer to which is on its way. */
    private readonly answering = new Set<string>();
    /** When an answer that was not taken goes out again, and how many times in a row it was not. */
    private readonly answerAgain = new Map<string, { at: number; failures: number }>();
    /** Connections whose events are being worked on. */
    private readonly eventing = new Set<string>();
    /** How many times in a row a connection had events that were due and none that could be worked on. */
    private readonly idleEvents = new Map<string, number>();
    private isPushing = false;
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
        this.answerAgain.clear();
        const { db } = this.services.store;
        const starts = `"machineId"=$1 AND "finishedAt" IS NULL AND state='waiting_device'`;
        const tryNow = async () => {
            if (await db.read(tx => queryOne(tx, `SELECT 1 FROM automation_runs WHERE ${starts} LIMIT 1`, [machineId])))
                await db.write(tx =>
                    tx.execute(`UPDATE automation_runs SET "nextTryAt"=$2 WHERE ${starts}`, [machineId, this.now()])
                );
            this.wake();
        };
        this.keepWorking(tryNow());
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

    /** One look at everything. It reads, and writes only what there is to change. Answers how long nothing more has to happen. */
    private async tick(): Promise<number> {
        const { store, runs, waiting } = this.services;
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
        const events = await db.read(tx => this.services.eventStarts.due(tx));
        for (const connectionId of events.connections) this.workOnEvents(connectionId);
        await this.endLostRuns();
        await this.recallPeople();

        const now = this.now();
        if (now - this.cleanedUpAt >= CLEAN_UP_MS && !this.isCleaning) {
            this.cleanedUpAt = now;
            this.keepWorking(this.cleanUp());
        }
        await this.dropLostAnswers();
        const { tries, open, stops, answers, nextAt, pushAt, hasPushes } = await db.read(async tx => ({
            tries: await queryAll<Pick<RunRow, 'id' | 'machineId' | 'nextTryAt' | 'startUntil' | 'sentAt'>>(
                tx,
                `SELECT id, "machineId", "nextTryAt", "startUntil", "sentAt" FROM automation_runs WHERE "finishedAt" IS NULL AND state='waiting_device' ORDER BY "nextTryAt", position`
            ),
            open: await queryAll<Pick<RunRow, 'machineId' | 'spaceId'>>(
                tx,
                'SELECT DISTINCT "machineId", "spaceId" FROM automation_runs WHERE "finishedAt" IS NULL AND "takenAt" IS NOT NULL'
            ),
            answers: await queryAll<Pick<AnswerRow, 'id' | 'runId'> & { machineId: string }>(
                tx,
                `SELECT a.id, a."runId", r."machineId" FROM automation_answers a JOIN automation_runs r ON r.id=a."runId"
                 WHERE a.state='waiting' ORDER BY a."answeredAt"`
            ),
            pushAt: await waiting.nextPushAt(tx),
            hasPushes: await waiting.hasPushes(tx),
            stops: await queryAll<{ machineId: string }>(tx, 'SELECT DISTINCT "machineId" FROM automation_stops'),
            nextAt: await queryOne<{ at: number | null }>(tx, 'SELECT MIN("nextAt") AS at FROM automation_schedules'),
        }));
        if (this.stopped) return 0;
        const waitingAnswers = new Set(answers.map(({ id }) => id));
        for (const id of this.answerAgain.keys()) if (!waitingAnswers.has(id)) this.answerAgain.delete(id);
        for (const { machineId } of stops) this.sendStops(machineId);
        for (const answer of answers) this.sendAnswer(answer);
        if (hasPushes) this.sendPushes();
        // A start that no device has heard of ends on time, also while others keep its device busy.
        const isOver = (run: (typeof tries)[number]) => run.sentAt === null && (run.startUntil ?? 0) <= now;
        const isFull = (machineId: string) => (this.starting.get(machineId) ?? 0) >= PARALLEL_STARTS;
        for (const run of tries)
            if (!this.busy.has(run.id) && (isOver(run) || ((run.nextTryAt ?? 0) <= now && !isFull(run.machineId))))
                this.hold(run.id, run.machineId);
        for (const { machineId, spaceId } of open) this.watch(machineId, spaceId);

        const times = [
            ...(nextAt?.at == null ? [] : [nextAt.at]),
            ...(events.nextAt === undefined ? [] : [events.nextAt]),
            ...tries
                .filter(({ id }) => !this.busy.has(id))
                .flatMap(run => {
                    if (!isFull(run.machineId)) return [run.nextTryAt ?? now];
                    // The next place that gets free wakes the loop.
                    return run.sentAt === null ? [run.startUntil ?? now] : [];
                }),
            ...(open.length > 0 ? [now + this.times.accessMs] : []),
            // One whose time has passed waits for its device, which wakes the loop when it is back.
            ...[...this.stopAgainAt.values(), ...[...this.answerAgain.values()].map(({ at }) => at)].filter(
                at => at > now
            ),
            ...(pushAt === undefined || this.isPushing ? [] : [pushAt]),
            this.cleanedUpAt + CLEAN_UP_MS,
        ];
        return Math.max(least, Math.min(...times) - this.now());
    }

    /** Each connection has its own pace, so a service that is slow to answer holds up no other. */
    private workOnEvents(connectionId: string): void {
        if (this.eventing.has(connectionId)) return;
        this.eventing.add(connectionId);
        this.keepWorking(
            this.services.eventStarts
                .work(connectionId, () => this.stopped)
                .then(async hasWorked => {
                    if (hasWorked) return void this.idleEvents.delete(connectionId);
                    // One look can come too late for what another has done. More of them in a row must not become a loop without a pause.
                    const idle = (this.idleEvents.get(connectionId) ?? 0) + 1;
                    this.idleEvents.set(connectionId, idle);
                    if (idle > 1) await this.pause(this.growing(idle - 1));
                })
                .catch(async error => {
                    await this.pause(this.times.noAnswerMs);
                    throw error;
                })
                .finally(() => {
                    this.eventing.delete(connectionId);
                    this.wake();
                })
        );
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
            const { store, runs } = this.services;
            if (await store.db.read(tx => runs.hasLateTimes(tx))) await store.db.write(tx => runs.boundTimes(tx));
            this.stopAgainAt.clear();
            this.answerAgain.clear();
            this.cleanedUpAt = Math.min(this.cleanedUpAt, now);
        }
        this.lookedAt = now;
    }

    private async cleanUp(): Promise<void> {
        const { store, runs, events } = this.services;
        this.isCleaning = true;
        try {
            while (!this.stopped && (await store.db.read(tx => runs.hasOldRuns(tx)))) {
                await store.db.write(tx => runs.removeOldRuns(tx));
                await this.pause(CLEAN_UP_PAUSE_MS);
            }
            while (!this.stopped && (await store.db.read(tx => events.hasOld(tx)))) {
                await store.db.write(tx => events.removeOld(tx));
                await this.pause(CLEAN_UP_PAUSE_MS);
            }
            if (!this.stopped && (await store.db.read(tx => runs.hasTheRest(tx))))
                await store.db.write(tx => runs.removeTheRest(tx));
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

    /** Whoever a run waits for may have lost the access since, and then somebody else has to hear of it. */
    private async recallPeople(): Promise<void> {
        const { db } = this.services.store;
        for (const id of await db.read(runsToRecall)) await db.write(tx => recallRun(tx, id, this.now()));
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
        const run = await takeNewestVersion(tx, waiting, automation, now);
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

    /**
     * Whether the person who started the run by hand, also through an agent, may still see the Space. A run that a trigger started hangs on nobody: an administrator
     * confirmed the automation, and who happened to change the task is no part of that.
     */
    private async hasStarter(tx: BackendTransaction, run: RunRow): Promise<boolean> {
        return (
            run.triggerType !== 'manual' || run.startedBy === null || this.canStillUse(tx, run.spaceId, run.startedBy)
        );
    }

    private async canStillUse(tx: BackendTransaction, spaceId: string, person: string): Promise<boolean> {
        const { store } = this.services;
        const { userId } = JSON.parse(person) as Pick<AutomationAuthor, 'userId'>;
        return (await store.isActiveUser(tx, userId)) && (await store.access.canUseSpace(tx, spaceId, userId));
    }

    private async tryStart(id: string): Promise<void> {
        const { store, tunnel, device, withEnsureLock, organizationGit } = this.services;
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
        const missing = blockerOf(await this.readiness(machineId, spaceId, run.folderId), document);
        if (missing) return this.postpone(id, missing);

        let found: IntegrationCheckout | undefined;
        try {
            if (run.event !== null)
                found = await this.services.eventStarts.checkoutOf(JSON.parse(run.event) as RunEvent);
        } catch (error) {
            console.error('A service did not say what code a run is about', error instanceof Error ? error.name : '');
            return this.postpone(id, { text: NO_CODE });
        }

        let prepared: Awaited<ReturnType<typeof prepareSpace>>;
        try {
            prepared = await prepareSpace(
                store,
                tunnel,
                withEnsureLock,
                organizationGit,
                machineId,
                spaceId,
                run.folderId ?? undefined,
                found?.ref
            );
        } catch (error) {
            return this.postpone(id, {
                text: error instanceof GitHubRefused ? error.message : 'The Space could not be prepared on the device',
            });
        }

        const checkout = found && checkoutForDevice(found, prepared.git);
        if (checkout && !checkout.success) return this.postpone(id, { text: NO_CODE });

        // Written down before it leaves: whatever happens from here on, Cloud knows that the device may have the run.
        const sent = await store.db.write(async tx => {
            const current = await this.startable(tx, id);
            const validMs = Math.min(AUTOMATION_START_WINDOW_MS, (current?.startUntil ?? 0) - this.now());
            if (!current || validMs <= 0) return undefined;
            // Saved while the device was being asked: that version may need another device, so everything is asked again.
            if (current.version !== run.version) return 'changed' as const;
            const isOutsiders = Boolean(current.outsider) || (await isInChatOfOutsider(tx, current, document));
            await changeRun(
                tx,
                current,
                {
                    sentAt: current.sentAt ?? this.now(),
                    outsider: Number(isOutsiders),
                    checkout: checkout ? JSON.stringify(checkout.data) : null,
                },
                this.now()
            );
            const places = await placesOf(tx, store, spaceId);
            // Says it again in the words the tunnel will ask for, so a start never leaves for an access that is not there.
            await automationActor(tx, store, machineId, spaceId);
            const task =
                current.taskId === null ? undefined : await this.services.runs.taskOf(tx, current, current.taskId);
            return { validMs, document: shown(document, places, names), task, outsider: Number(isOutsiders) };
        });
        if (sent === 'changed') return;
        if (!sent) return this.postpone(id, { text: 'The device needed too long to prepare the Space' });
        let answer: Taken;
        try {
            answer = await device.start(machineId, spaceId, {
                runId: id,
                projectId: prepared.projectId,
                ...(prepared.folder && { folderId: prepared.folder }),
                ...(prepared.git && { git: prepared.git }),
                ...(checkout && { checkout: checkout.data }),
                document: sent.document,
                roleIds: roleIdsOf(document),
                subject: subjectOf(run),
                trigger: {
                    type: run.triggerType,
                    firedAt: run.plannedAt,
                    ...(run.startedBy && { actor: (JSON.parse(run.startedBy) as AutomationAuthor).name }),
                    ...(sent.task && { task: { key: sent.task.key, title: sent.task.title } }),
                    ...(run.event && { event: eventForDevice(JSON.parse(run.event) as RunEvent, sent) }),
                    ...(run.triggerWhen && { when: JSON.parse(run.triggerWhen) as AutomationTaskConditions }),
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
            await changeRun(
                tx,
                run,
                {
                    takenAt: this.now(),
                    state: 'preparing',
                    waitSince: null,
                    waitReason: null,
                    waitText: null,
                    startUntil: null,
                    nextTryAt: null,
                },
                this.now()
            );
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
            else await changeRun(tx, run, { waitReason: reason, waitText, nextTryAt }, now);
        });
    }

    private async readiness(machineId: string, spaceId: string, folderId: string | null): Promise<AutomationDevice> {
        const { store, tunnel, organizationGit } = this.services;
        const space = await store.db.read(tx =>
            queryOne<{ teamId: string }>(tx, 'SELECT "teamId" FROM spaces WHERE id=$1', [spaceId])
        );
        if (!space) throw new BackendError('not_found', 'Space not found');
        return readinessOfDevice(store, tunnel, organizationGit, {
            teamId: space.teamId,
            machineId,
            spaceId,
            folder: folderId ?? '',
        });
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

    /* --------------------------------- Answers -------------------------------- */

    /** The answer when it may still go to the device. One whose person lost the access meanwhile is taken back, and the run asks again. */
    private async sendableAnswer(tx: BackendTransaction, id: string) {
        const answer = await answerById(tx, id);
        const run = answer?.state === 'waiting' ? await runById(tx, answer.runId) : null;
        if (!answer || !run) return undefined;
        if (await this.canStillUse(tx, run.spaceId, answer.answeredBy!)) return { answer, run };
        await dropAnswer(tx, answer, this.now());
        return undefined;
    }

    /** Also while the device is away: others see at once that the question is open again. */
    private async dropLostAnswers(): Promise<void> {
        const { db } = this.services.store;
        const lost = await db.read(async tx => {
            const ids: string[] = [];
            for (const { id, answeredBy, spaceId } of await queryAll<
                Pick<AnswerRow, 'id' | 'answeredBy'> & { spaceId: string }
            >(
                tx,
                `SELECT a.id, a."answeredBy", r."spaceId" FROM automation_answers a JOIN automation_runs r ON r.id=a."runId" WHERE a.state='waiting'`
            ))
                if (!(await this.canStillUse(tx, spaceId, answeredBy!))) ids.push(id);
            return ids;
        });
        for (const id of lost) await db.write(tx => this.sendableAnswer(tx, id));
    }

    /**
     * Brings an answer to its device. It is kept until the device has said what became of it, however long that is, and the device knows one it has already taken, so an
     * answer that is sent again after a lost reply or a restart of either side changes nothing.
     */
    private sendAnswer({ id, runId, machineId }: Pick<AnswerRow, 'id' | 'runId'> & { machineId: string }): void {
        const { store, device, runs } = this.services;
        if (this.answering.has(runId) || !device.isOnline(machineId)) return;
        if ((this.answerAgain.get(id)?.at ?? 0) > this.now()) return;
        const failures = this.answerAgain.get(id)?.failures ?? 0;
        this.answering.add(runId);
        this.answerAgain.delete(id);
        const again = () => {
            this.answerAgain.set(id, { at: this.now() + this.growing(failures + 1), failures: failures + 1 });
        };
        const send = async () => {
            const sendable = await store.db.write(tx => this.sendableAnswer(tx, id));
            if (!sendable || this.stopped) return;
            const { answer, run } = sendable;
            try {
                const said = await device.answer(machineId, run.spaceId, {
                    answerId: id,
                    runId,
                    questionId: answer.questionId,
                    ...(JSON.parse(answer.answer!) as Pick<AutomationAnswer, 'answers' | 'note'>),
                    by: JSON.parse(answer.answeredBy!) as { userId: string; name: string },
                });
                if (!said.taken && said.later) return again();
                await store.db.write(async tx => {
                    if (said.report) await runs.report(tx, machineId, said.report);
                    const outcome = said.taken ? 'delivered' : said.reason === 'invalid' ? 'reopened' : 'not_taken';
                    await settleAnswer(tx, id, outcome, this.now());
                });
            } catch (error) {
                if (!(error instanceof NoAnswer)) throw error;
                again();
            }
        };
        this.keepWorking(
            send()
                .catch(error => {
                    again();
                    throw error;
                })
                .finally(() => {
                    this.answering.delete(runId);
                    this.wake();
                })
        );
    }

    /* --------------------------------- Pushes --------------------------------- */

    private sendPushes(): void {
        if (this.isPushing) return;
        this.isPushing = true;
        const { store, waiting, push } = this.services;
        const send = async () => {
            // One after another, so what is shown and what is taken away stay in order.
            for (let hasMore = true; hasMore && !this.stopped; ) {
                const taken = await store.db.write(tx => waiting.takePushes(tx));
                for (const { userId, run, show } of taken.pushes)
                    if (show) await push.sendRun(userId, run, show);
                    else await push.removeRun(userId, run);
                hasMore = taken.hasMore;
            }
        };
        this.keepWorking(
            send().finally(() => {
                this.isPushing = false;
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
                await changeRun(
                    tx,
                    run,
                    {
                        state: 'retrying',
                        finishedAt: null,
                        deviceSeq: Math.max(0, run.deviceSeq - 1),
                        retryKey: key,
                    },
                    this.now()
                );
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
                        await changeRun(
                            tx,
                            run,
                            {
                                state: before.state,
                                finishedAt: before.finishedAt,
                                deviceSeq: before.deviceSeq,
                                retryKey: before.retryKey,
                            },
                            this.now()
                        );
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
const NO_CODE = 'The connected service did not say which commit this is about';
const BUSY = 'The device is busy with other requests';

const REFUSED: Record<Extract<AutomationRunTaken, { taken: false }>['reason'], string> = {
    stopped: 'The run was stopped on the device before it began',
    expired: 'The start came too late',
    invalid: 'The device does not understand this automation',
    busy: 'The device takes no work now',
    not_found: 'The device does not have the Space',
    failed: 'The device could not start the run',
};

/** What stands in the way only of a pull request. */
const NEEDED_FOR_PULL_REQUESTS: ReadonlySet<AutomationReason> = new Set([
    'pull_requests_signed_out',
    'pull_requests_unsupported',
    'connection_no_pull_requests',
]);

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
        if (check.id === 'git' && (check.reason === 'push_denied' || check.reason === 'connection_broken') && !pushes)
            continue;
        if (!opens && NEEDED_FOR_PULL_REQUESTS.has(check.reason)) continue;
        const text = AUTOMATION_REASON_TEXT[check.reason];
        return { text: check.subject ? `${text}: ${check.subject}` : text };
    }
    return undefined;
}
