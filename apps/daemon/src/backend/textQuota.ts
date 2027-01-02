import { databaseNumber, queryOne } from './database';
import { BackendError } from './errors';

import type { BackendTransaction } from './database';

/** Charged for each stored row besides its text: identifiers, dates and indexes. */
const ROW_BYTES = 128;
/** Charged for a write besides what it sends, for the history it leaves. The next measurement replaces the estimate. */
const WRITE_BYTES = 512;
/**
 * How far over the limit each kind of write may go: a full Organization can still change its tasks, and one that is past that
 * can still archive them and let go of claims.
 */
const ALLOWANCE = { add: 1, edit: 1.1, settle: 2, delete: Number.POSITIVE_INFINITY };
/** A full Organization loses its stored answers this old: only a request repeated much later would ask for one. */
const ANSWER_KEPT_WHEN_FULL_MS = 60 * 60_000;
const MEASURE_AGAIN_MS = 10 * 60_000;
/** Measuring takes at most this part of the time: after one that took 100 ms the next waits 5 seconds. */
const MEASURE_PAUSE = 50;
/** The same after a deletion, so the room it made can be used at once. */
const MEASURE_PAUSE_FREED = 10;
const FREE_MEASURE_MS = 10;
const MAX_TEAMS = 10_000;

/** Tables that hold what an Organization wrote: their text columns, and how a row leads to the Space (`s`) it is in. */
const TEXT_TABLES: readonly (readonly [table: string, columns: readonly string[], join: string])[] = [
    ['tasks', ['title', 'description', 'createdBy'], 's.id=x."spaceId"'],
    ['task_statuses', ['name'], 's.id=x."spaceId"'],
    ['task_labels', ['name', 'color'], 's.id=x."spaceId"'],
    ['space_folders', ['name', 'gitUrl'], 's.id=x."spaceId"'],
    ['space_icons', ['icon'], 's.id=x."spaceId"'],
    ['memory_notes', ['name', 'description', 'body', 'author'], 'x.scope=\'space\' AND x."subjectId"=s.id'],
    ['idempotency_keys', ['key', 'route', 'response'], "x.scope='space:' || s.id"],
];
/** What people and agents wrote in automations. The copies of runs are not theirs to delete, and go away by themselves. */
const AUTOMATION_TEXT = ['document', 'names', 'savedBy'] as const;
const TASK_TEXT_TABLES: readonly (readonly [table: string, columns: readonly string[]])[] = [
    ['task_comments', ['author', 'body']],
    ['task_events', ['actor', 'fromValue', 'toValue']],
    ['task_references', ['folderId', 'path', 'url', 'title']],
    ['task_locations', ['chatId', 'runId', 'path', 'prUrl']],
    ['task_claims', ['actor', 'reason']],
    ['task_local_chats', ['localChatId']],
    ['task_label_links', []],
    ['task_assignees', ['assigneeId', 'name']],
    ['task_deps', []],
];

function usageQuery(dialect: BackendTransaction['dialect']): string {
    // SQLite would start from the rows of all Organizations; a CROSS JOIN keeps the order written here.
    const join = dialect === 'sqlite' ? 'CROSS JOIN' : 'JOIN';
    const size = (columns: readonly string[]) =>
        [
            ROW_BYTES,
            ...columns.map(column =>
                dialect === 'postgres'
                    ? `COALESCE(OCTET_LENGTH(x."${column}"),0)`
                    : `COALESCE(LENGTH(CAST(x."${column}" AS BLOB)),0)`
            ),
        ].join('+');
    return `SELECT CAST(COALESCE(SUM(bytes),0) AS BIGINT) AS bytes FROM (${[
        `SELECT COUNT(*)*${ROW_BYTES * 4} AS bytes FROM spaces WHERE "teamId"=$1`,
        `SELECT SUM(${size(['spaceIds'])}) FROM invitations x WHERE x."teamId"=$1`,
        ...TEXT_TABLES.map(
            ([table, columns, condition]) =>
                `SELECT SUM(${size(columns)}) FROM spaces s ${join} ${table} x ON ${condition} WHERE s."teamId"=$1`
        ),
        `SELECT SUM(${size(AUTOMATION_TEXT)}) FROM spaces s ${join} automations a ON a."spaceId"=s.id ${join} automation_versions x ON x."automationId"=a.id WHERE s."teamId"=$1`,
        ...TASK_TEXT_TABLES.map(
            ([table, columns]) =>
                `SELECT SUM(${size(columns)}) FROM spaces s ${join} tasks t ON t."spaceId"=s.id ${join} ${table} x ON x."taskId"=t.id WHERE s."teamId"=$1`
        ),
    ].join(' UNION ALL ')}) AS organization_text`;
}

interface KnownUsage {
    bytes: number;
    measuredAt: number;
    /** When the text may be measured again, on the clock of `performance.now()`. */
    nextMeasureAt: number;
    /** Something was deleted since, and when that may bring a measurement forward again. */
    freed: boolean;
    nextFreedAt: number;
}

/** What a request writes, by its route; `undefined` when an Organization's text does not grow from it. */
export interface TextWrite {
    /** The Space or the Organization that is charged. */
    spaceId?: string;
    teamId?: string;
    kind: keyof typeof ALLOWANCE;
    /** The Organization a Space may come to: only one that really arrives is charged as such. */
    arrivesIn?: string;
    /** The size of the request says little about the result: measure instead of estimating. */
    measure?: boolean;
}

const SPACE_ROUTE = /^\/v1\/spaces\/([^/]+)(?:\/(.+))?$/;
const ADDING_ROUTE =
    /^(?:tasks|tasks\/[^/]+\/(?:comments|locations)|labels|folders|memory|memory\/import|import|automations)$/;
const SETTLING_ROUTE = /^(?:tasks\/archive|tasks\/[^/]+\/archive|claims\/[^/]+)$/;
/** Settings that replace themselves, and what only reads. Retention also makes room. A run is no text of the Organization. */
const FREE_ROUTE =
    /^(?:github.*|task-retention(?:\/preview)?|automations\/check|automations\/[^/]+\/(?:verify|enabled|runs)|automation-runs\/[^/]+\/(?:cancel|answer|again|retry))$/;

export function textWrite(method: string, path: string, body: Record<string, unknown>): TextWrite | undefined {
    if (method === 'GET' || method === 'HEAD') return undefined;
    const teamId = typeof body.teamId === 'string' ? body.teamId : undefined;
    if (method === 'POST' && path === '/v1/invitations') return teamId ? { teamId, kind: 'add' } : undefined;
    // Both answer with the Space that is there when it was made before.
    if (method === 'POST' && (path === '/v1/spaces' || path === '/v1/spaces/transfer'))
        return teamId ? { teamId, kind: 'add', arrivesIn: teamId } : undefined;
    const match = SPACE_ROUTE.exec(path);
    if (!match) return undefined;
    const spaceId = decodeURIComponent(match[1]!);
    const route = match[2];
    if (method === 'DELETE') return { spaceId, kind: 'delete' };
    if (!route) return { spaceId, kind: 'edit', ...(teamId && { arrivesIn: teamId }) };
    if (FREE_ROUTE.test(route)) return undefined;
    if (method === 'POST' && SETTLING_ROUTE.test(route)) return { spaceId, kind: 'settle' };
    return {
        spaceId,
        kind: method === 'POST' && ADDING_ROUTE.test(route) ? 'add' : 'edit',
        ...(route === 'import' && { measure: true }),
    };
}

/**
 * The text one Organization may keep: tasks, comments, history, labels, notes and icons, with the answers stored for repeated
 * requests. Attachments have a quota of their own. The size is measured now and then and estimated in between.
 */
export class BackendTextQuota {
    private readonly known = new Map<string, KnownUsage>();

    constructor(readonly limitBytes: number | null = null) {}

    async usage(
        tx: BackendTransaction,
        teamId: string
    ): Promise<{ usedBytes: number; limitBytes: number } | undefined> {
        if (this.limitBytes === null) return undefined;
        const known = this.known.get(teamId);
        const usedBytes = known && !this.canMeasure(known) ? known.bytes : await this.measure(tx, teamId);
        return { usedBytes, limitBytes: this.limitBytes };
    }

    /**
     * Makes a write and charges it, inside its transaction: a refusal rolls it back, and only someone who may write there
     * learns that the Organization is full. `size` is what the write stores, `undefined` when it stored nothing.
     */
    async around<T>(
        tx: BackendTransaction,
        write: TextWrite,
        work: () => Promise<T>,
        size: (answer: T) => number | undefined = () => 0
    ): Promise<T> {
        if (this.limitBytes === null) return work();
        const { arrivesIn } = write;
        if (write.kind === 'delete') {
            // The Space itself may be gone afterwards.
            const known = this.known.get((await this.team(tx, write.spaceId!)) ?? '');
            const answer = await work();
            if (known) {
                known.freed = true;
                known.nextMeasureAt = Math.min(known.nextMeasureAt, known.nextFreedAt);
            }
            return answer;
        }
        const before = arrivesIn && (await this.spaces(tx, arrivesIn));
        const answer = await work();
        const bytes = size(answer);
        if (bytes === undefined) return answer;
        if (arrivesIn && (await this.spaces(tx, arrivesIn)) !== before)
            // A Space that moves brings all its text to the other Organization.
            await this.charge(tx, { teamId: arrivesIn, kind: 'add', measure: write.spaceId !== undefined }, bytes);
        else if (!arrivesIn || write.spaceId) await this.charge(tx, write, bytes);
        return answer;
    }

    private async charge(tx: BackendTransaction, write: TextWrite, bytes: number): Promise<void> {
        if (this.limitBytes === null) return;
        const teamId = write.teamId ?? (await this.team(tx, write.spaceId!));
        if (teamId === undefined) return;
        const limit = Math.floor(this.limitBytes * ALLOWANCE[write.kind]);
        const growth = bytes + WRITE_BYTES;

        const previous = this.known.get(teamId);
        const before = previous?.bytes;
        let measured = false;
        if (previous && !write.measure && !(this.isOld(previous) && this.canMeasure(previous)))
            previous.bytes += growth;
        else {
            await this.measure(tx, teamId);
            measured = true;
        }
        if (this.known.get(teamId)!.bytes > limit && !measured && this.canMeasure(previous!)) {
            await this.measure(tx, teamId);
            measured = true;
        }
        if (this.known.get(teamId)!.bytes > limit && measured && (await this.dropAnswers(tx, teamId)))
            await this.measure(tx, teamId);
        const known = this.known.get(teamId)!;
        if (known.bytes <= limit) return;

        // What was written goes away with the transaction, so a size measured with it is only good until the next one.
        known.bytes = before ?? Math.max(0, known.bytes - growth);
        if (measured) known.measuredAt = 0;
        throw new BackendError(
            'too_large',
            'This organization has no space left for tasks and comments. Delete old ones to add more.',
            { key: 'daemon_text_storage_full' }
        );
    }

    /** Frees what the Organization cannot delete itself; true when there was something. */
    private async dropAnswers(tx: BackendTransaction, teamId: string): Promise<boolean> {
        const dropped = await tx.execute(
            `DELETE FROM idempotency_keys WHERE scope IN (SELECT 'space:' || id FROM spaces WHERE "teamId"=$1) AND "createdAt"<$2`,
            [teamId, Date.now() - ANSWER_KEPT_WHEN_FULL_MS]
        );
        return dropped > 0;
    }

    private isOld(known: KnownUsage): boolean {
        return Date.now() - known.measuredAt > MEASURE_AGAIN_MS;
    }

    private canMeasure(known: KnownUsage): boolean {
        return performance.now() >= known.nextMeasureAt;
    }

    private async measure(tx: BackendTransaction, teamId: string): Promise<number> {
        const started = performance.now();
        const row = await tx.one<{ bytes: number | bigint }>(usageQuery(tx.dialect), [teamId]);
        const bytes = databaseNumber(row!.bytes);
        const ended = performance.now();
        const took = ended - started;
        const previous = this.known.get(teamId);
        this.known.delete(teamId);
        if (this.known.size >= MAX_TEAMS) this.known.delete(this.known.keys().next().value!);
        this.known.set(teamId, {
            bytes,
            measuredAt: Date.now(),
            nextMeasureAt: took < FREE_MEASURE_MS ? ended : ended + took * MEASURE_PAUSE,
            freed: false,
            nextFreedAt: previous?.freed ? ended + took * MEASURE_PAUSE_FREED : (previous?.nextFreedAt ?? 0),
        });
        return bytes;
    }

    private async spaces(tx: BackendTransaction, teamId: string): Promise<number> {
        const row = await tx.one<{ n: number | bigint }>('SELECT count(*) AS n FROM spaces WHERE "teamId"=$1', [
            teamId,
        ]);
        return databaseNumber(row!.n);
    }

    private async team(tx: BackendTransaction, spaceId: string): Promise<string | undefined> {
        return (await queryOne<{ teamId: string }>(tx, 'SELECT "teamId" FROM spaces WHERE id=$1', [spaceId]))?.teamId;
    }
}
