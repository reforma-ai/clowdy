import { queryAll, queryOne } from '../database';
import { connectedOf, connectionById } from '../integrations/connections';
import { type AutomationRow, readableVersion } from './automations';
import { type Chain, chainOf, ORIGIN_FIELDS, type OriginRun, pageKey } from './origin';
import { placesOf, repositoryKey, repositoryOf } from './places';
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

import type { IntegrationCheckout, IntegrationEvent } from '@clowdy/integrations';
import type { AutomationEventTrigger, IntegrationDescription, IntegrationTrigger } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendIntegrations, ConnectionRow } from '../integrations/connections';
import type { BackendStore } from '../store';
import type { RunEvent, RunRow } from './runs';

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
        const event = JSON.parse(row.event) as IntegrationEvent;
        const { db } = this.store;
        // Most events fit nothing, and the service is not asked about those.
        if (!(await db.read(tx => this.fitting(tx, row, event))).some) {
            await db.write(tx => this.start(tx, row, event));
            return;
        }
        const from = await db.read(tx => this.originOf(tx, row, event));
        if (from === 'wait') {
            await db.write(tx => this.postpone(tx, row, HOLD_STEP_MS));
            return;
        }
        // The account of the connection is on no team. What it made was made by the runs that were found.
        const isAsked = from.onTeam === true && !event.by?.isOwn;
        const starter = isAsked ? { ...from, onTeam: await this.isOnTeam(row.connectionId, event) } : from;
        await db.write(tx => this.start(tx, row, event, starter));
    }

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
        { at, by, subject }: IntegrationEvent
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
        const makers = await queryAll<OriginRun>(
            tx,
            `SELECT ${ORIGIN_FIELDS} FROM automation_run_links l JOIN automation_runs r ON r.id=l."runId" JOIN spaces s ON s.id=r."spaceId"
             WHERE l.url=$1 AND s."teamId"=$2 AND (r."finishedAt" IS NULL OR r."finishedAt">=$3)`,
            [page, teamId, since]
        );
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
            await queryAll<Pick<RunRow, 'outsider'>>(
                tx,
                `SELECT DISTINCT r.outsider FROM automation_runs r JOIN spaces s ON s.id=r."spaceId"
                 WHERE s."teamId"=$1 AND r."sentAt" IS NOT NULL AND r.state<>'waiting_user' AND (r."finishedAt" IS NULL OR r."finishedAt">$2)`,
                [teamId, receivedAt - hold]
            )
        ).filter(({ outsider }) => isAuthors || isOwn || outsider);
        if (working.length > 0 && Math.abs(this.now() - receivedAt) < hold) return 'wait';
        // Nobody said that it is theirs. With a run of an outsider about, that is not enough to call it the team's.
        const isUnsure = isOwn || (isAuthors && working.some(({ outsider }) => Boolean(outsider)));
        return { onTeam: isUnsure ? undefined : true, isRun: isUnsure, chain: chainOf([]) };
    }

    /** The code that a run is about, as the service has it now. Nothing for a service without code, and it throws when the service does not say. */
    async checkoutOf({ connectionId, subject, shown }: RunEvent): Promise<IntegrationCheckout | undefined> {
        if (!this.integrations.modules.get(shown.service)?.checkout) return undefined;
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
        starter?: Starter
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
        if (known && starter) await this.startAll(tx, event, fired, starter, known);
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
        const chosen = new Map<string, { trigger: EventTriggerRow; no?: NoStart }>();
        for (const trigger of fired) {
            const isAdmitted = admits(trigger.who, event, starter);
            const earlier = chosen.get(trigger.automationId);
            // A trigger that lets them in wins over one that could not find out.
            if (isAdmitted === false || (earlier && !(earlier.no && isAdmitted))) continue;
            chosen.set(trigger.automationId, { trigger, ...(isAdmitted === undefined && { no: UNKNOWN }) });
        }
        const { chain } = starter;
        const isOutsider = chain.outsider || starter.onTeam !== true;
        for (const { trigger: row, no } of chosen.values()) {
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
                        ...chain,
                        outsider: isOutsider,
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
