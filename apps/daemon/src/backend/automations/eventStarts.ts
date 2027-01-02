import { queryAll, queryOne } from '../database';
import { connectedOf, connectionById } from '../integrations/connections';
import { type AutomationRow, readableVersion } from './automations';
import { type DeviceRuns, NoAnswer } from './deviceRuns';
import { type Chain, chainOf, ORIGIN_FIELDS, type OriginRun, pageKey } from './origin';
import { placesOf, repositoryKey, repositoryOf } from './places';
import { changeRun, type RunEvent, type RunRow, replaces } from './runs';
import {
    aside,
    type Facts,
    fits,
    markUnreadable,
    type NoStart,
    readFacts,
    startByTrigger,
    type TriggerRow,
} from './triggers';

import type { IntegrationCheckout, IntegrationEvent, IntegrationSubject } from '@clowdy/integrations';
import type {
    AutomationEventTrigger,
    AutomationRunMessage,
    IntegrationDescription,
    IntegrationTrigger,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendIntegrations, ConnectionRow } from '../integrations/connections';
import type { BackendStore } from '../store';

const TABLE = 'automation_event_triggers';
/** How long an event waits for a run to say that what was opened is its own. The service can be faster than the device. */
const HOLD_MS = 60_000;
/** The same for what people write about something that is there, since they wait for an answer. */
const SHORT_HOLD_MS = 10_000;
const HOLD_STEP_MS = 5_000;
/** A subject whose last run ended this long ago is quiet, and the next start about it begins a new chain. */
const QUIET_MS = 60 * 60_000;
/** After a fault of Cloud. */
const AGAIN_MS = 60_000;
const GIVE_UP_MS = 60 * 60_000;
/** How often a message for a chat is tried while its device is away or its run has no chat yet. */
const MESSAGE_STEP_MS = 15_000;
/** The clocks of a device and of a service differ a little. */
const CLOCKS_MS = 60_000;
/** No event waits longer than this for its next try, unless the clock went back. */
const LONGEST_WAIT_MS = 2 * AGAIN_MS;
/** Times the same event may be looked at in one pass. What needs it more often waits for the next one. */
const LOOKS = 3;
const DUE = '("tryAt"<=$1 OR "tryAt">$2)';
/** Events about one subject go one after the other, so those behind another one are nobody's turn yet. */
const IS_FIRST = `NOT EXISTS (SELECT 1 FROM integration_events o WHERE o."connectionId"=e."connectionId" AND o."subjectId"=e."subjectId"
    AND o."tryAt" IS NOT NULL AND o.position<e.position)`;

const UNKNOWN: NoStart = {
    failure: 'starter_unknown',
    error: 'The service did not say whether the person who caused the event is on the team',
};

interface EventRow {
    connectionId: string;
    position: number;
    event: string;
    receivedAt: number;
    tryAt: number | null;
}

/** An event that waits, with what is known of it by then. */
interface WaitingEvent extends IntegrationEvent {
    known?: {
        /** When its subject was opened, which never changes. */
        openedAt?: number;
        /** The automations whose run has heard it. They start nothing for it any more, also when that run ends before the event is done. */
        told?: string[];
    };
}

interface EventTriggerRow extends TriggerRow {
    who: string;
}

/** Who stands behind an event. `onTeam` is empty when nobody could say. */
interface Starter {
    onTeam: boolean | undefined;
    /** A run that is not the team's did it, or could have, with the account of somebody who is. So the name says nothing. */
    isRun: boolean;
    chain: Chain;
}

/** Whether `who can start` lets them: nothing when it cannot be known. */
function admits(who: string, { by }: IntegrationEvent, { onTeam, isRun }: Starter): boolean | undefined {
    const allowed: unknown = JSON.parse(who);
    if (allowed === 'anyone') return true;
    if (allowed === 'team') return onTeam;
    if (!by || isRun) return onTeam === false ? false : undefined;
    return (allowed as { people: string[] }).people.includes(by.id);
}

/** The automations that whoever it was may start, each once, and those where nobody could say. */
function admitted(fired: readonly EventTriggerRow[], event: IntegrationEvent, starter: Starter) {
    const chosen = new Map<string, { trigger: EventTriggerRow; no?: NoStart }>();
    for (const trigger of fired) {
        const isAdmitted = admits(trigger.who, event, starter);
        const earlier = chosen.get(trigger.automationId);
        // A trigger that lets them in wins over one that could not find out.
        if (isAdmitted === false || (earlier && !(earlier.no && isAdmitted))) continue;
        chosen.set(trigger.automationId, { trigger, ...(isAdmitted === undefined && { no: UNKNOWN }) });
    }
    return [...chosen.values()];
}

/** Whether a run was at work at that time, as the clocks of a device and of a service have it. */
const wasAtWork = ({ sentAt, finishedAt }: Pick<RunRow, 'sentAt' | 'finishedAt'>, at: number) =>
    sentAt !== null && sentAt - CLOCKS_MS <= at && (finishedAt === null || finishedAt + CLOCKS_MS >= at);

const isOutsiders = ({ chain, onTeam }: Starter) => chain.outsider || onTeam !== true;

/** What became of a message. `gone`: no chat answers for it any more, so it is as if no run had been there. */
type Became = 'done' | 'waits' | 'gone';

/** Conditions as they are kept. One that the service has no more, or a required one without a value, must never read as "every event". */
function readConditions(text: string, { conditions }: IntegrationTrigger): Facts | undefined {
    const when = readFacts(
        text,
        conditions.map(({ id }) => id)
    );
    return when &&
        conditions.every(({ id, required }) => !required || (Object.hasOwn(when, id) && when[id]!.length > 0))
        ? when
        : undefined;
}

/** What automations do with the events that were accepted. Everything it knows is in the database, so a restart loses none and starts none twice. */
export class AutomationEventStarts {
    constructor(
        private readonly store: BackendStore,
        private readonly integrations: BackendIntegrations,
        private readonly device: Pick<DeviceRuns, 'isOnline' | 'message'>,
        private readonly now: () => number = Date.now
    ) {}

    /** The connections with events to work on, and when the next one is due. */
    async due(tx: BackendTransaction): Promise<{ connections: string[]; nextAt: number | undefined }> {
        const now = this.now();
        const rows = await queryAll<{ connectionId: string; at: number }>(
            tx,
            `SELECT "connectionId", MIN(CASE WHEN ${DUE} THEN 0 ELSE "tryAt" END) AS at FROM integration_events e
             WHERE "tryAt" IS NOT NULL AND ${IS_FIRST}
             GROUP BY "connectionId" ORDER BY MIN("receivedAt")`,
            [now, now + LONGEST_WAIT_MS]
        );
        const waiting = rows.filter(({ at }) => at > now).map(({ at }) => at);
        return {
            connections: rows.filter(({ at }) => at <= now).map(({ connectionId }) => connectionId),
            nextAt: waiting.length > 0 ? Math.min(...waiting) : undefined,
        };
    }

    /** Works on the events of one connection, in the order they came. Answers whether there was any to work on. */
    async work(connectionId: string, isStopped: () => boolean): Promise<boolean> {
        let last: number | undefined;
        let looks = 0;
        while (!isStopped()) {
            const row = await this.store.db.read(tx => this.next(tx, connectionId));
            if (!row) break;
            looks = row.position === last ? looks + 1 : 1;
            last = row.position;
            try {
                if (looks > LOOKS) await this.store.db.write(tx => this.postpone(tx, row, HOLD_STEP_MS));
                else await this.settle(row);
            } catch (error) {
                console.error('An event could not be worked on', error instanceof Error ? error.name : 'unknown');
                const isOver = Math.abs(this.now() - row.receivedAt) > GIVE_UP_MS;
                await this.store.db.write(async tx => {
                    if (isOver) await done(tx, row);
                    else await this.postpone(tx, row, AGAIN_MS);
                });
            }
        }
        return last !== undefined;
    }

    /** The first event that is due and has none about the same subject in front of it. */
    private next(tx: BackendTransaction, connectionId: string): Promise<EventRow | null> {
        const now = this.now();
        return queryOne<EventRow>(
            tx,
            `SELECT * FROM integration_events e WHERE "connectionId"=$3 AND "tryAt" IS NOT NULL AND ${DUE} AND ${IS_FIRST}
             ORDER BY position LIMIT 1`,
            [now, now + LONGEST_WAIT_MS, connectionId]
        );
    }

    private async postpone(tx: BackendTransaction, { connectionId, position }: EventRow, ms: number): Promise<void> {
        await tx.execute('UPDATE integration_events SET "tryAt"=$3 WHERE "connectionId"=$1 AND position=$2', [
            connectionId,
            position,
            this.now() + ms,
        ]);
    }

    private async settle(row: EventRow): Promise<void> {
        const event = JSON.parse(row.event) as WaitingEvent;
        const { db } = this.store;
        const kind = await db.read(tx => this.messageKind(tx, row, event));
        if (kind) {
            const maker = await this.makerOf(row, event, kind);
            const became = maker === 'waits' ? maker : maker && (await this.tellMaker(row, event, kind, maker));
            if (became === 'waits') return this.wait(row);
            if (became === 'done' || kind === 'checks') {
                await db.write(tx => done(tx, row));
                return;
            }
        }
        // Most events fit nothing, and the service is not asked about those.
        if (!(await db.read(tx => this.fitting(tx, row, event))).some) {
            await db.write(tx => this.start(tx, row, event));
            return;
        }
        let from = await db.read(tx => this.originOf(tx, row, event));
        // A run of an outsider made nothing of what was there before it, whether it linked that or is only at work now.
        if ((from === 'wait' || from.isRun) && event.by?.isAuthor && !event.by.opened) {
            const openedAt = await this.openedAtOf(row, event).catch(() => undefined);
            if (openedAt !== undefined) from = await db.read(tx => this.originOf(tx, row, event, openedAt));
        }
        if (from === 'wait') {
            await db.write(tx => this.postpone(tx, row, HOLD_STEP_MS));
            return;
        }
        // The account of the connection is on no team. What it made was made by the runs that were found.
        const isAsked = from.onTeam === true && !event.by?.isOwn;
        const starter = isAsked ? { ...from, onTeam: await this.isOnTeam(row.connectionId, event) } : from;
        const told = kind ? await this.tellOpenRuns(row, event, starter) : undefined;
        if (told === 'waits') return this.wait(row);
        await db.write(tx => this.start(tx, row, event, starter, told));
    }

    /* -------------------------------- Messages ------------------------------- */

    private readonly wait = (row: EventRow) => this.store.db.write(tx => this.postpone(tx, row, MESSAGE_STEP_MS));
    /** Keeps with an event what is not to be asked or done again when its work goes on. */
    private async remember(
        { connectionId, position }: EventRow,
        event: WaitingEvent,
        known: WaitingEvent['known']
    ): Promise<void> {
        event.known = { ...event.known, ...known };
        await this.store.db.write(tx =>
            tx.execute(
                'UPDATE integration_events SET event=$3 WHERE "connectionId"=$1 AND position=$2 AND "tryAt" IS NOT NULL',
                [connectionId, position, JSON.stringify(event)]
            )
        );
    }

    private async openedAtOf(row: EventRow, event: WaitingEvent): Promise<number | undefined> {
        if (event.known?.openedAt === undefined) {
            const openedAt = (await this.codeOf(row.connectionId, event.subject))?.openedAt;
            if (openedAt !== undefined) await this.remember(row, event, { openedAt });
        }
        return event.known?.openedAt;
    }

    private readonly isOver = ({ receivedAt }: EventRow) => Math.abs(this.now() - receivedAt) > GIVE_UP_MS;

    /** What the event is for a chat, or nothing when it only starts automations. */
    private async messageKind(
        tx: BackendTransaction,
        { connectionId }: EventRow,
        { on }: IntegrationEvent
    ): Promise<AutomationRunMessage['kind'] | undefined> {
        const service = (await connectionById(tx, connectionId))?.service;
        const module = service === undefined ? undefined : this.integrations.modules.get(service);
        if (module?.reports?.includes(on)) return 'checks';
        return module?.description.triggers.find(({ id }) => id === on)?.message && 'tag';
    }

    /**
     * The run that made what the event is about: it has the link, it was at work when that was opened, and it is not about the same itself. A run that only linked it, as a review
     * does, answers for nothing. When several fit, one of the team is believed before one of an outsider, whose word it is that it made it.
     */
    private async makerOf(
        row: EventRow,
        event: WaitingEvent,
        kind: AutomationRunMessage['kind']
    ): Promise<RunRow | 'waits' | undefined> {
        const { connectionId, receivedAt } = row;
        const { subject, commit } = event;
        const page = subject.url ? pageKey(subject.url) : undefined;
        const { db } = this.store;
        const { linked, isWorking } = await db.read(async tx => {
            const connection = await connectionById(tx, connectionId);
            const ofTeam = `FROM automation_runs r JOIN spaces s ON s.id=r."spaceId" WHERE s."teamId"=$1 AND r."takenAt" IS NOT NULL`;
            if (!connection || page === undefined) return { linked: [], isWorking: false };
            return {
                linked: await queryAll<RunRow>(
                    tx,
                    `SELECT r.* ${ofTeam} AND r.id IN (SELECT "runId" FROM automation_run_links WHERE url=$2)
                        AND (r."subjectKey" IS NULL OR r."subjectKey"<>$3) ORDER BY r."createdAt" DESC, r.position DESC`,
                    [connection.teamId, page, `${connectionId}:${subject.id}`]
                ),
                isWorking:
                    (await queryOne(tx, `SELECT 1 ${ofTeam} AND r."finishedAt" IS NULL LIMIT 1`, [
                        connection.teamId,
                    ])) !== null,
            };
        });
        if (linked.length === 0) {
            // Checks can fail before the device has said what its run opened. Nobody waits for an answer to them.
            const isEarly = kind === 'checks' && isWorking && Math.abs(this.now() - receivedAt) < HOLD_MS;
            return isEarly ? 'waits' : undefined;
        }
        const openedAt = await this.openedAtOf(row, event);
        if (openedAt === undefined) return undefined;
        const makers = linked.filter(run => wasAtWork(run, openedAt));
        const maker = makers.find(({ outsider }) => !outsider) ?? makers[0];
        if (!maker) return undefined;
        if (!this.isOver(row) && !this.device.isOnline(maker.machineId)) return 'waits';
        // The newest commit is asked for only now, since it can change while the device is away.
        if (commit !== undefined && (await this.codeOf(connectionId, subject))?.commit !== commit) return undefined;
        return maker;
    }

    private async tellMaker(
        row: EventRow,
        event: IntegrationEvent,
        kind: AutomationRunMessage['kind'],
        maker: RunRow
    ): Promise<Became> {
        if (kind === 'tag') {
            const onTeam = await this.isOnTeam(row.connectionId, event);
            if (onTeam === false) return 'done';
            if (onTeam === undefined) return this.isOver(row) ? this.lose(maker) : 'waits';
        }
        return this.tell(row, event, maker, { kind });
    }

    /**
     * A new run would take the place of one that waits or works, so that one hears the words in its stead. Somebody can tag several times in one review. Answers which automations
     * have nothing more to start.
     */
    private async tellOpenRuns(
        row: EventRow,
        event: WaitingEvent,
        starter: Starter
    ): Promise<ReadonlySet<string> | 'waits'> {
        const { db } = this.store;
        const told = new Set(event.known?.told);
        for (const { run, no } of await db.read(tx => this.openRuns(tx, row, event, starter))) {
            if (told.has(run.automationId)) continue;
            // The hour is over: it starts as if there was none, and is seen.
            if (no || run.takenAt === null) {
                if (this.isOver(row)) continue;
                return 'waits';
            }
            const isOutsider = isOutsiders(starter);
            if (isOutsider && !run.outsider)
                await db.write(tx => changeRun(tx, run, { outsider: Number(isOutsider) }, this.now()));
            const became = await this.tell(row, event, run, {
                kind: 'tag',
                isForOpenRun: true,
                ...(isOutsider && { outsider: true }),
            });
            if (became === 'waits') return became;
            if (became === 'done') {
                told.add(run.automationId);
                await this.remember(row, event, { told: [...told] });
            }
        }
        return told;
    }

    private async openRuns(tx: BackendTransaction, row: EventRow, event: IntegrationEvent, starter: Starter) {
        const open: { run: RunRow; no?: NoStart }[] = [];
        const { fired } = await this.fitting(tx, row, event);
        for (const { trigger, no } of admitted(fired, event, starter)) {
            const run = await queryOne<RunRow>(
                tx,
                `SELECT * FROM automation_runs WHERE "automationId"=$1 AND "subjectKey"=$2 AND "finishedAt" IS NULL AND "cancelRequestedAt" IS NULL
                 ORDER BY position DESC LIMIT 1`,
                [trigger.automationId, `${row.connectionId}:${event.subject.id}`]
            );
            const automation = await queryOne<AutomationRow>(tx, 'SELECT * FROM automations WHERE id=$1', [
                trigger.automationId,
            ]);
            const version = automation && (await readableVersion(tx, automation));
            if (run && version && replaces(version.document)) open.push({ run, ...(no && { no }) });
        }
        return open;
    }

    /** Gives the words of an event to the chat of a run. */
    private async tell(
        row: EventRow,
        { subject, by, text, commit }: IntegrationEvent,
        run: RunRow,
        how: Pick<AutomationRunMessage, 'kind' | 'isForOpenRun' | 'outsider'>
    ): Promise<Became> {
        const { machineId, spaceId } = run;
        let reason = 'later';
        if (this.device.isOnline(machineId))
            try {
                const answer = await this.device.message(machineId, spaceId, {
                    messageId: `${row.connectionId}:${row.position}`,
                    runId: run.id,
                    title: subject.title,
                    url: subject.url!,
                    ...how,
                    ...(by && { by: by.name }),
                    ...(text && { text }),
                    ...(commit && { commit }),
                });
                if (answer.taken) return 'done';
                reason = answer.reason;
            } catch (error) {
                if (!(error instanceof NoAnswer)) throw error;
            }
        if (reason === 'gone') return 'gone';
        return reason === 'limit' || this.isOver(row) ? this.lose(run) : 'waits';
    }

    /** People see at the run that somebody wrote in vain. */
    private async lose(run: RunRow): Promise<Became> {
        await this.store.db.write(tx => changeRun(tx, run, { note: 'message_lost' }, this.now()));
        return 'done';
    }

    /* --------------------------------- Starts -------------------------------- */

    /** The triggers of an event that begin to fit, and those that cannot be read. An Organization is asked only about its own Spaces. */
    private async fitting(tx: BackendTransaction, { connectionId }: EventRow, event: IntegrationEvent) {
        const connection = await connectionById(tx, connectionId);
        const service = connection ? this.integrations.describe(connection.service) : undefined;
        const described = service?.triggers.find(({ id }) => id === event.on);
        const fired: EventTriggerRow[] = [];
        const unreadable: EventTriggerRow[] = [];
        if (!connection || !service || !described) return { some: false, fired, unreadable };
        for (const trigger of await queryAll<EventTriggerRow>(
            tx,
            `SELECT t.* FROM ${TABLE} t JOIN spaces s ON s.id=t."spaceId"
             WHERE t."connectionId"=$1 AND t.event=$2 AND s."teamId"=$3 ORDER BY t."automationId", t.position`,
            [connectionId, event.on, connection.teamId]
        )) {
            const when = readConditions(trigger.conditions, described);
            if (!when) unreadable.push(trigger);
            else if (!fits(event.facts, when) || (event.before && fits(event.before, when))) continue;
            else if (!described.repository || (await this.isInRepository(tx, trigger, event))) fired.push(trigger);
        }
        return { some: fired.length > 0, fired, unreadable, known: { connection, service, described } };
    }

    /** Whether it happened in the repository of the automation's folder, as that is now. */
    private async isInRepository(
        tx: BackendTransaction,
        { automationId, spaceId }: EventTriggerRow,
        { repository }: IntegrationEvent
    ): Promise<boolean> {
        const key = repository && repositoryKey(repository);
        const automation = await queryOne<AutomationRow>(tx, 'SELECT * FROM automations WHERE id=$1', [automationId]);
        const version = automation && (await readableVersion(tx, automation));
        if (!key || !version) return false;
        return repositoryOf(version.document, await placesOf(tx, this.store, spaceId)) === key;
    }

    /**
     * The runs behind what the event is about, since they work with the account of a person. What they made keeps their trust and goes on with their chain, whoever writes
     * about it. Only who opened it is the run itself and not that person.
     */
    private async originOf(
        tx: BackendTransaction,
        { connectionId, receivedAt }: EventRow,
        { at, by, subject }: IntegrationEvent,
        openedAt?: number
    ): Promise<Starter | 'wait'> {
        const page = subject.url ? pageKey(subject.url) : undefined;
        if (page === undefined) return { onTeam: by?.isOwn ? undefined : true, isRun: false, chain: chainOf([]) };
        // The name of the connection's own account says even less than that of a person: only the run does.
        const isOwn = Boolean(by?.isOwn);
        // A run can also open a draft and make it ready later, or add the label: each time the name is that of the author and not of the run.
        const isAuthors = Boolean(by?.opened || by?.isAuthor);
        const { teamId } = (await connectionById(tx, connectionId))!;
        // A run opens something before it ends. One that only says so could otherwise keep what the team opens later from starting anything.
        const since = by?.opened ? Math.min(at, receivedAt) - HOLD_MS : 0;
        const linked = await queryAll<OriginRun & Pick<RunRow, 'sentAt' | 'finishedAt'>>(
            tx,
            `SELECT ${ORIGIN_FIELDS}, r."sentAt", r."finishedAt" FROM automation_run_links l JOIN automation_runs r ON r.id=l."runId" JOIN spaces s ON s.id=r."spaceId"
             WHERE l.url=$1 AND s."teamId"=$2 AND (r."finishedAt" IS NULL OR r."finishedAt">=$3)`,
            [page, teamId, since]
        );
        const makers = openedAt === undefined ? linked : linked.filter(run => wasAtWork(run, openedAt));
        if (makers.length > 0) {
            const { outsider } = chainOf(makers);
            // The chain goes on from the newest run about it, so a start by a person begins a new one. A start that was refused is no run.
            const newest = await queryOne<OriginRun & Pick<RunRow, 'finishedAt'>>(
                tx,
                `SELECT ${ORIGIN_FIELDS}, r."finishedAt" FROM automation_runs r JOIN spaces s ON s.id=r."spaceId"
                 WHERE s."teamId"=$1 AND (r."subjectKey"=$2 OR r.id IN (SELECT "runId" FROM automation_run_links WHERE url=$3))
                    AND (r."takenAt" IS NOT NULL OR r."finishedAt" IS NULL)
                 ORDER BY r."createdAt" DESC, r.depth DESC LIMIT 1`,
                [teamId, `${connectionId}:${subject.id}`, page]
            );
            const isQuiet = !newest || (newest.finishedAt !== null && receivedAt - newest.finishedAt > QUIET_MS);
            const isOutsiders = (isAuthors || isOwn) && outsider;
            return {
                // The word of an outsider's run is no proof, so people see that nothing started and can start it.
                onTeam: isOutsiders ? undefined : true,
                isRun: isOutsiders,
                chain: { ...chainOf(isQuiet ? [] : [newest]), outsider },
            };
        }
        // A run that waits for a person opens nothing meanwhile, and nobody may keep the team waiting with a question.
        const hold = isAuthors ? HOLD_MS : SHORT_HOLD_MS;
        const working = (
            await queryAll<Pick<RunRow, 'outsider' | 'sentAt' | 'finishedAt'>>(
                tx,
                `SELECT r.outsider, r."sentAt", r."finishedAt" FROM automation_runs r JOIN spaces s ON s.id=r."spaceId"
                 WHERE s."teamId"=$1 AND r."sentAt" IS NOT NULL AND r.state<>'waiting_user' AND (r."finishedAt" IS NULL OR r."finishedAt">$2)`,
                [teamId, receivedAt - hold]
            )
        ).filter(run => (isAuthors || isOwn || run.outsider) && (openedAt === undefined || wasAtWork(run, openedAt)));
        if (working.length > 0 && Math.abs(this.now() - receivedAt) < hold) return 'wait';
        // Nobody said that it is theirs. With a run of an outsider about, that is not enough to call it the team's.
        const isUnsure = isOwn || (isAuthors && working.some(({ outsider }) => Boolean(outsider)));
        return { onTeam: isUnsure ? undefined : true, isRun: isUnsure, chain: chainOf([]) };
    }

    /** The code that a run is about, as the service has it now. Nothing for a service without code, and it throws when the service does not say. */
    async checkoutOf({ connectionId, subject, shown }: RunEvent): Promise<IntegrationCheckout | undefined> {
        return this.integrations.modules.get(shown.service)?.checkout && this.codeOf(connectionId, subject);
    }

    private async codeOf(connectionId: string, subject: IntegrationSubject): Promise<IntegrationCheckout | undefined> {
        const row = await this.store.db.read(tx => connectionById(tx, connectionId));
        const connection = row && this.integrations.open(row);
        // A connection that is gone has no code to give, and a run about code must not start without it.
        if (!connection || typeof connection === 'string') throw new Error('not connected');
        return this.integrations.call(
            async context => await connection.module.checkout?.(subject, connectedOf(connection), context)
        );
    }

    private async isOnTeam(connectionId: string, { by, subject }: IntegrationEvent): Promise<boolean | undefined> {
        if (!by) return undefined;
        const row = await this.store.db.read(tx => connectionById(tx, connectionId));
        const connection = row && this.integrations.open(row);
        if (!connection || typeof connection === 'string') return undefined;
        try {
            const answer: unknown = await this.integrations.call(context =>
                connection.module.isOnTeam({ id: by.id, name: by.name }, subject, connectedOf(connection), context)
            );
            return typeof answer === 'boolean' ? answer : undefined;
        } catch (error) {
            console.error('A service did not say who is on the team', error instanceof Error ? error.name : 'unknown');
            return undefined;
        }
    }

    /** Starts what fits now, which can be something else than when the service was asked, and is done with the event in the same transaction. */
    private async start(
        tx: BackendTransaction,
        row: EventRow,
        event: IntegrationEvent,
        starter?: Starter,
        told?: ReadonlySet<string>
    ): Promise<void> {
        const isOpen = await queryOne(
            tx,
            'SELECT 1 FROM integration_events WHERE "connectionId"=$1 AND position=$2 AND "tryAt" IS NOT NULL',
            [row.connectionId, row.position]
        );
        if (!isOpen) return;
        const { fired, unreadable, known } = await this.fitting(tx, row, event);
        // Something began to wait for it meanwhile, so everything is asked from the start.
        if (fired.length > 0 && !starter) return;
        await markUnreadable(tx, TABLE, unreadable);
        const rest = told ? fired.filter(({ automationId }) => !told.has(automationId)) : fired;
        if (known && starter) await this.startAll(tx, event, rest, starter, known);
        await done(tx, row);
    }

    private async startAll(
        tx: BackendTransaction,
        event: IntegrationEvent,
        fired: readonly EventTriggerRow[],
        starter: Starter,
        {
            connection,
            service,
            described,
        }: { connection: ConnectionRow; service: IntegrationDescription; described: IntegrationTrigger }
    ): Promise<void> {
        for (const { trigger: row, no } of admitted(fired, event, starter)) {
            if (described.once && (await this.hasRun(tx, row.automationId, connection, event))) continue;
            await aside(tx, `An event could not start ${row.automationId}:`, async () =>
                startByTrigger(
                    tx,
                    TABLE,
                    row,
                    await placesOf(tx, this.store, row.spaceId),
                    this.now(),
                    trigger => ({
                        trigger: { type: 'event', at: this.now() },
                        event: eventOf(event, connection, service, trigger as AutomationEventTrigger),
                        ...starter.chain,
                        outsider: isOutsiders(starter),
                    }),
                    no
                )
            );
        }
    }

    /** Whether this event already had a run of the automation about the same subject, one that could do something. */
    private async hasRun(
        tx: BackendTransaction,
        automationId: string,
        { id }: ConnectionRow,
        { on, subject }: IntegrationEvent
    ): Promise<boolean> {
        const runs = await queryAll<{ event: string | null }>(
            tx,
            `SELECT event FROM automation_runs WHERE "subjectKey"=$1 AND "automationId"=$2 AND ("takenAt" IS NOT NULL OR "finishedAt" IS NULL)`,
            [`${id}:${subject.id}`, automationId]
        );
        return runs.some(run => run.event !== null && (JSON.parse(run.event) as RunEvent).shown.on === on);
    }
}

/** The event has done all it will. What was in it is not needed any more, and that it was here is. */
const done = (tx: BackendTransaction, { connectionId, position }: EventRow) =>
    tx.execute('UPDATE integration_events SET "tryAt"=NULL, event=NULL WHERE "connectionId"=$1 AND position=$2', [
        connectionId,
        position,
    ]);

const eventOf = (
    { on, subject, by, text }: IntegrationEvent,
    { id, name }: ConnectionRow,
    service: IntegrationDescription,
    { when }: AutomationEventTrigger
): RunEvent => ({
    connectionId: id,
    subject,
    shown: {
        service: service.id,
        connection: name,
        on,
        ...(when && { when }),
        ...(by && { by: by.name }),
        ...(text && { text }),
        subject: { title: subject.title, ...(subject.url && { url: subject.url }) },
    },
});
