import { randomUUID } from 'node:crypto';
import {
    flattenAutomationSteps,
    integrationValueId,
    MAX_AUTOMATION_YAML_BYTES,
    MAX_SPACE_AUTOMATIONS,
    validateAutomationDocument,
} from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { canonicalJson } from '../idempotency';
import { ensureSpace } from '../tasks/context';
import {
    accountKey,
    changesOf,
    hasDeadCondition,
    type KnownNames,
    missingPlace,
    PLACE_TEXT,
    placeOf,
    placesOf,
    renamed,
    repositoryOf,
    resolversOf,
    type SpacePlaces,
    shown,
} from './places';
import { refusal } from './refusal';
import { resultWarnings } from './resultWarnings';
import { endWaitingRuns, lastRunsOf } from './runs';
import { firstTime } from './schedule';

import type {
    AutomationAuthor,
    AutomationChange,
    AutomationDetail,
    AutomationDocument,
    AutomationEventConditions,
    AutomationListItem,
    AutomationPlace,
    AutomationProblem,
    AutomationSave,
    AutomationScheduleTrigger,
    AutomationValidationIssue,
    AutomationVersionDetail,
    AutomationVersionInfo,
    AutomationWhoCanStart,
    IntegrationDescription,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';
import type { AutomationAsker } from './caller';

export interface AutomationRow {
    id: string;
    spaceId: string;
    name: string;
    enabled: number;
    version: number;
    verifiedVersion: number | null;
    createdAt: number;
    updatedAt: number;
    updatedBy: string;
    deletedAt: number | null;
}

interface VersionRow {
    version: number;
    document: string;
    names: string;
    savedAt: number;
    savedBy: string;
    verifiedAt: number | null;
    verifiedBy: string | null;
    fromVersion: number | null;
}

/** A version as it is stored: the document names devices, folders and roles by ID. */
export interface StoredVersion {
    document: AutomationDocument;
    names: KnownNames;
}

/** When its schedules start it next, and whether one of its task or event triggers could not do its work. */
interface Clock {
    nextAt: number | null;
    broken: number | null;
}

interface Checked {
    problems: AutomationValidationIssue[];
    warnings: AutomationValidationIssue[];
    /** Present when there are no problems. */
    stored?: StoredVersion;
}

const LISTED_VERSIONS = 20;
/** One of the triggers of the automation `id` could not do its work. */
const brokenOf = (id: string) =>
    `(SELECT MAX(broken) FROM (${['automation_task_triggers', 'automation_event_triggers']
        .map(table => `SELECT broken FROM ${table} WHERE "automationId"=${id}`)
        .join(' UNION ALL ')}) AS triggers)`;
/** What keeps a part of the triggers from working, and not the schedules. */
const PARTIAL: readonly (AutomationProblem | undefined)[] = [
    'condition_missing',
    'connection_missing',
    'trigger_broken',
];

/** Grows the number a client compares, and answers it. */
export async function grow(tx: BackendTransaction, spaceId: string, what: 'automations' | 'runs'): Promise<number> {
    const row = await queryOne<{ n: number }>(
        tx,
        `INSERT INTO automation_spaces ("spaceId", automations, runs) VALUES ($1,$2,$3)
         ON CONFLICT ("spaceId") DO UPDATE SET ${what}=automation_spaces.${what}+1 RETURNING ${what} AS n`,
        [spaceId, what === 'automations' ? 1 : 0, what === 'runs' ? 1 : 0]
    );
    return row!.n;
}

export async function automationOf(
    tx: BackendTransaction,
    spaceId: string,
    id: string,
    { deleted = false } = {}
): Promise<AutomationRow> {
    const row = await queryOne<AutomationRow>(tx, 'SELECT * FROM automations WHERE id=$1 AND "spaceId"=$2', [
        id,
        spaceId,
    ]);
    if (!row || (row.deletedAt !== null && !deleted)) throw new BackendError('not_found', 'Automation not found');
    return row;
}

async function versionRow(tx: BackendTransaction, automationId: string, version: number): Promise<VersionRow> {
    const row = await queryOne<VersionRow>(
        tx,
        'SELECT * FROM automation_versions WHERE "automationId"=$1 AND version=$2',
        [automationId, version]
    );
    if (!row) throw new BackendError('not_found', 'Version not found');
    return row;
}

/** The stored version, or nothing when its text is not what was written there. */
function readStored({ document, names }: Pick<VersionRow, 'document' | 'names'>): StoredVersion | undefined {
    try {
        const stored = { document: JSON.parse(document) as AutomationDocument, names: JSON.parse(names) as KnownNames };
        // Goes through every step and every name, as all that reads a document does.
        renamed(stored.document, (_, id) => stored.names[id] ?? id);
        return stored;
    } catch {
        return undefined;
    }
}

/** What people see of a version that cannot be read. Nothing may run by it. */
const emptyVersion = (name: string): StoredVersion => ({ document: { name, triggers: [], flow: [] }, names: {} });
const toShow = (row: Pick<VersionRow, 'document' | 'names'>, name: string): StoredVersion =>
    readStored(row) ?? emptyVersion(name);

export async function versionOf(tx: BackendTransaction, automationId: string, version: number): Promise<StoredVersion> {
    const stored = readStored(await versionRow(tx, automationId, version));
    if (!stored)
        throw refusal('document_invalid', 'The automation cannot be read. Save it anew or restore an earlier version');
    return stored;
}

/** The newest version, or nothing when it cannot be read. */
export const readableVersion = async (tx: BackendTransaction, { id, version }: Pick<AutomationRow, 'id' | 'version'>) =>
    readStored(await versionRow(tx, id, version));

/** A version for people to look at, which always answers. */
export const versionToShow = async (
    tx: BackendTransaction,
    automation: { id: string; name: string },
    version: number
): Promise<StoredVersion> => toShow(await versionRow(tx, automation.id, version), automation.name);

const infoOf = (row: VersionRow): AutomationVersionInfo => ({
    version: row.version,
    savedAt: row.savedAt,
    savedBy: JSON.parse(row.savedBy) as AutomationAuthor,
    ...(row.verifiedAt !== null && { verifiedAt: row.verifiedAt }),
    ...(row.verifiedBy !== null && { verifiedBy: JSON.parse(row.verifiedBy) as { userId: string; name: string } }),
    ...(row.fromVersion !== null && { fromVersion: row.fromVersion }),
});

const INFO =
    'version, \'\' AS document, \'\' AS names, "savedAt", "savedBy", "verifiedAt", "verifiedBy", "fromVersion"';

export const isVerified = (row: Pick<AutomationRow, 'version' | 'verifiedVersion'>) =>
    row.verifiedVersion === row.version;

const isSchedule = (trigger: { type: string }): trigger is AutomationScheduleTrigger => trigger.type === 'schedule';

/** What Cloud is built with, for the triggers by events. */
export interface KnownServices {
    /** The service with this ID. */
    describe: (service: string) => IntegrationDescription | undefined;
    /** Whether a repository belongs to the account of a connection. */
    hasRepository: (service: string, repository: string, account: string) => boolean;
}

const serviceOf = (places: SpacePlaces, { describe }: KnownServices, connectionId: string) => {
    const connection = places.connections.find(({ id }) => id === connectionId);
    return connection && describe(connection.service);
};

/** A trigger that follows the folder hears nothing when the folder is not a repository of its connection, so such a document is not saved. */
function foreignRepositories(
    document: AutomationDocument,
    places: SpacePlaces,
    services: KnownServices
): AutomationValidationIssue[] {
    const repository = repositoryOf(document, places);
    const isForeign = document.triggers.some(trigger => {
        if (trigger.type !== 'event') return false;
        const described = serviceOf(places, services, trigger.connection)?.triggers.find(({ id }) => id === trigger.on);
        if (!described?.repository) return false;
        const { service, account } = places.connections.find(({ id }) => id === trigger.connection)!;
        return !repository || !services.hasRepository(service, repository, account);
    });
    const message = 'A start listens to the repository of the folder, and that is none of the connected account';
    return isForeign ? [{ path: 'where.folder', code: 'foreign_repository', message }] : [];
}

/** Checks a document with the one validator, against what the Space has today. */
function check(input: unknown, places: SpacePlaces, services: KnownServices, names?: KnownNames): Checked {
    const { ok, document, errors, warnings, resolved } = validateAutomationDocument(input, {
        resolvers: resolversOf(places, names),
        requireDevice: true,
        integrationOf: id => serviceOf(places, services, id),
    });
    if (!ok || !document || !resolved) return { problems: errors, warnings };
    if (Buffer.byteLength(JSON.stringify(document)) > MAX_AUTOMATION_YAML_BYTES)
        return { problems: [{ path: '', code: 'too_large', message: 'The automation is too large' }], warnings };
    const resolvers = resolversOf(places);
    const known: KnownNames = {};
    const stored = renamed(document, (kind, text) => {
        const found = resolvers[kind]!(text) as { id: string; label: string };
        known[found.id] = found.label;
        const account = kind === 'connection' && places.connections.find(({ id }) => id === found.id)?.account;
        if (account) known[accountKey(found.id)] = account;
        return found.id;
    });
    stored.name = stored.name.trim();
    const foreign = foreignRepositories(stored, places, services);
    if (foreign.length > 0) return { problems: foreign, warnings };
    return { problems: [], warnings, stored: { document: stored, names: known } };
}

/** The same with a refusal for a document that has problems. */
function checked(input: unknown, places: SpacePlaces, services: KnownServices, names?: KnownNames): StoredVersion {
    const { stored, problems, warnings } = check(input, places, services, names);
    if (!stored) throw refusal('document_invalid', 'The automation has problems', { problems, warnings });
    return stored;
}

/** Automations and their versions. Who may call what is decided before, by `askerOf` in the same transaction. */
export class BackendAutomationStore {
    constructor(
        private readonly store: BackendStore,
        private readonly now: () => number = Date.now,
        private readonly services: KnownServices = { describe: () => undefined, hasRepository: () => false }
    ) {}

    async list(tx: BackendTransaction, spaceId: string): Promise<{ automations: AutomationListItem[] }> {
        const rows = await queryAll<AutomationRow & Pick<VersionRow, 'document' | 'names'> & Clock>(
            tx,
            `SELECT a.*, v.document, v.names,
                (SELECT MIN(s."nextAt") FROM automation_schedules s WHERE s."automationId"=a.id) AS "nextAt",
                ${brokenOf('a.id')} AS broken
             FROM automations a JOIN automation_versions v ON v."automationId"=a.id AND v.version=a.version
             WHERE a."spaceId"=$1 AND a."deletedAt" IS NULL ORDER BY a."nameKey"`,
            [spaceId]
        );
        if (rows.length === 0) return { automations: [] };
        const places = await placesOf(tx, this.store, spaceId);
        const last = await lastRunsOf(
            tx,
            rows.map(({ id }) => id)
        );
        return { automations: rows.map(row => this.item(row, readStored(row), places, row, last.get(row.id))) };
    }

    private item(
        row: AutomationRow,
        stored: StoredVersion | undefined,
        places: SpacePlaces,
        { nextAt, broken }: Clock,
        lastRun: AutomationListItem['lastRun']
    ): AutomationListItem {
        const { document, names } = stored ?? emptyVersion(row.name);
        const problem = stored ? this.problem(row, document, places, Boolean(broken)) : 'unreadable';
        const place = placeOf(document, places, names);
        return {
            id: row.id,
            spaceId: row.spaceId,
            name: row.name,
            ...(document.description && { description: document.description }),
            enabled: Boolean(row.enabled),
            version: row.version,
            verifiedVersion: row.verifiedVersion,
            triggers: shown(document, places, names).triggers,
            ...(place && { place }),
            ...(problem && { problem }),
            nextRunAt: problem && !PARTIAL.includes(problem) ? null : nextAt,
            ...(lastRun && { lastRun }),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            updatedBy: JSON.parse(row.updatedBy) as AutomationAuthor,
        };
    }

    private problem(
        row: Pick<AutomationRow, 'version' | 'verifiedVersion'>,
        document: AutomationDocument,
        places: SpacePlaces,
        isBroken: boolean
    ): AutomationProblem | undefined {
        if (!isVerified(row)) return 'not_verified';
        const missing = missingPlace(document, places);
        if (missing) return missing;
        const isGone = document.triggers.some(
            trigger => trigger.type === 'event' && !serviceOf(places, this.services, trigger.connection)
        );
        if (isGone) return 'connection_missing';
        if (isBroken) return 'trigger_broken';
        return hasDeadCondition(document, places) ? 'condition_missing' : undefined;
    }

    async detail(tx: BackendTransaction, spaceId: string, id: string): Promise<AutomationDetail> {
        const row = await automationOf(tx, spaceId, id);
        const places = await placesOf(tx, this.store, spaceId);
        const stored = await readableVersion(tx, row);
        const current = stored ?? emptyVersion(row.name);
        const clock = (await queryOne<Clock>(
            tx,
            `SELECT (SELECT MIN("nextAt") FROM automation_schedules WHERE "automationId"=$1) AS "nextAt",
                ${brokenOf('$1')} AS broken`,
            [id]
        ))!;
        const versions = await queryAll<VersionRow>(
            tx,
            `SELECT ${INFO} FROM automation_versions WHERE "automationId"=$1 ORDER BY version DESC LIMIT ${LISTED_VERSIONS}`,
            [id]
        );
        const document = shown(current.document, places, current.names);
        const verified = row.verifiedVersion === null ? undefined : await versionToShow(tx, row, row.verifiedVersion);
        const { problems, warnings } = check(current.document, places, this.services, current.names);
        const { teamId } = places;
        return {
            ...this.item(row, stored, places, clock, (await lastRunsOf(tx, [id])).get(id)),
            document,
            versions: versions.map(infoOf),
            changes: isVerified(row) ? [] : changesOf(verified, current, places),
            problems,
            warnings: [...warnings, ...(await resultWarnings(tx, { teamId, spaceId }, current.document))],
        };
    }

    async versions(
        tx: BackendTransaction,
        spaceId: string,
        id: string,
        { before, limit }: { before?: number; limit: number }
    ): Promise<{ versions: AutomationVersionInfo[]; nextBefore: number | null }> {
        await automationOf(tx, spaceId, id, { deleted: true });
        const rows = await queryAll<VersionRow>(
            tx,
            `SELECT ${INFO} FROM automation_versions WHERE "automationId"=$1 AND version<$2 ORDER BY version DESC LIMIT ${limit + 1}`,
            [id, before ?? Number.MAX_SAFE_INTEGER]
        );
        const page = rows.slice(0, limit);
        return { versions: page.map(infoOf), nextBefore: rows.length > limit ? page.at(-1)!.version : null };
    }

    async version(
        tx: BackendTransaction,
        spaceId: string,
        id: string,
        version: number
    ): Promise<AutomationVersionDetail> {
        const { name } = await automationOf(tx, spaceId, id, { deleted: true });
        const row = await versionRow(tx, id, version);
        const { document, names } = toShow(row, name);
        return { ...infoOf(row), document: shown(document, await placesOf(tx, this.store, spaceId), names) };
    }

    async changes(
        tx: BackendTransaction,
        spaceId: string,
        id: string,
        from: number,
        to: number
    ): Promise<{ changes: AutomationChange[] }> {
        const automation = await automationOf(tx, spaceId, id, { deleted: true });
        const places = await placesOf(tx, this.store, spaceId);
        const before = await versionToShow(tx, automation, from);
        const after = await versionToShow(tx, automation, to);
        return {
            changes: changesOf(before, after, places),
        };
    }

    async check(
        tx: BackendTransaction,
        spaceId: string,
        input: unknown,
        id?: string
    ): Promise<{
        ok: boolean;
        problems: AutomationValidationIssue[];
        warnings: AutomationValidationIssue[];
        place?: AutomationPlace;
        changes: AutomationChange[];
    }> {
        const row = id === undefined ? undefined : await automationOf(tx, spaceId, id);
        const places = await this.placesToName(tx, spaceId);
        const { stored, warnings, ...rest } = check(input, places, this.services);
        const problems = [...rest.problems];
        if (!stored) return { ok: false, problems, warnings, changes: [] };
        if (await this.isTaken(tx, spaceId, stored.document.name, id))
            problems.push({
                path: 'name',
                code: 'name_taken',
                message: 'Another automation of the Space has this name',
            });
        const current = row && (await versionToShow(tx, row, row.version));
        const place = placeOf(stored.document, places, stored.names);
        return {
            ok: problems.length === 0,
            problems,
            warnings: [...warnings, ...(await resultWarnings(tx, { teamId: places.teamId, spaceId }, stored.document))],
            ...(place && { place }),
            changes: changesOf(current, stored, places),
        };
    }

    async create(
        tx: BackendTransaction,
        asker: AutomationAsker,
        spaceId: string,
        input: unknown
    ): Promise<AutomationDetail> {
        await this.store.assertSpaceExists(tx, spaceId);
        const stored = checked(input, await this.placesToName(tx, spaceId), this.services);
        const { n } = (await queryOne<{ n: number }>(
            tx,
            'SELECT COUNT(*) AS n FROM automations WHERE "spaceId"=$1 AND "deletedAt" IS NULL',
            [spaceId]
        ))!;
        if (n >= MAX_SPACE_AUTOMATIONS)
            throw refusal('too_many', `A Space can have ${MAX_SPACE_AUTOMATIONS} automations`);
        await this.assertNameFree(tx, spaceId, stored.document.name);
        const id = `atm_${randomUUID()}`;
        const at = this.now();
        await tx.execute(
            `INSERT INTO automations (id, "spaceId", name, "nameKey", enabled, version, "verifiedVersion", "createdAt", "updatedAt", "updatedBy")
             VALUES ($1,$2,$3,$4,0,1,NULL,$5,$5,$6)`,
            [id, spaceId, stored.document.name, keyOf(stored.document.name), at, JSON.stringify(asker.author)]
        );
        await this.keep(tx, asker, id, 1, stored);
        if (asker.inPerson) await this.confirm(tx, asker, id, 1);
        await grow(tx, spaceId, 'automations');
        return this.detail(tx, spaceId, id);
    }

    async save(
        tx: BackendTransaction,
        asker: AutomationAsker,
        spaceId: string,
        id: string,
        { baseVersion, ...save }: AutomationSave & { baseVersion: number }
    ): Promise<AutomationDetail> {
        const row = await automationOf(tx, spaceId, id);
        if (row.version !== baseVersion)
            throw refusal('newer_version', 'Somebody saved a newer version', { currentVersion: row.version });
        const earlier = 'fromVersion' in save ? save.fromVersion : undefined;
        const source = earlier === undefined ? undefined : await versionOf(tx, id, earlier);
        const places = await this.placesToName(tx, spaceId);
        const stored =
            'document' in save
                ? checked(save.document, places, this.services)
                : checked(source!.document, places, this.services, source!.names);
        await this.assertNameFree(tx, spaceId, stored.document.name, id);

        const current = await versionToShow(tx, row, row.version);
        const isSame = canonicalJson(stored.document) === canonicalJson(current.document);
        // What an admin saves as it is, they have seen: it counts as confirmed like any other save of theirs.
        if (isSame && (isVerified(row) || !asker.inPerson)) return this.detail(tx, spaceId, id);
        const version = isSame ? row.version : row.version + 1;
        if (!isSame) {
            await this.keep(tx, asker, id, version, stored, earlier);
            await tx.execute(
                'UPDATE automations SET name=$2, "nameKey"=$3, version=$4, "updatedAt"=$5, "updatedBy"=$6 WHERE id=$1',
                [
                    id,
                    stored.document.name,
                    keyOf(stored.document.name),
                    version,
                    this.now(),
                    JSON.stringify(asker.author),
                ]
            );
        }
        if (asker.inPerson) await this.confirm(tx, asker, id, version);
        await this.syncTriggers(tx, id);
        await grow(tx, spaceId, 'automations');
        return this.detail(tx, spaceId, id);
    }

    async verify(
        tx: BackendTransaction,
        asker: AutomationAsker,
        spaceId: string,
        id: string,
        version: number
    ): Promise<AutomationDetail> {
        if (!asker.inPerson) throw new BackendError('forbidden');
        const row = await automationOf(tx, spaceId, id);
        if (row.version !== version)
            throw refusal('newer_version', 'Somebody saved a newer version', { currentVersion: row.version });
        if (!isVerified(row)) {
            await this.confirm(tx, asker, id, version);
            await this.syncTriggers(tx, id);
            await grow(tx, spaceId, 'automations');
        }
        return this.detail(tx, spaceId, id);
    }

    /** Switching off also ends what its triggers started and no device has yet. */
    async enable(
        tx: BackendTransaction,
        spaceId: string,
        id: string,
        enabled: boolean
    ): Promise<AutomationDetail & { endedRuns?: number }> {
        const row = await automationOf(tx, spaceId, id);
        if (enabled) await this.assertReady(tx, row);
        if (Boolean(row.enabled) !== enabled) {
            await tx.execute('UPDATE automations SET enabled=$2 WHERE id=$1', [id, enabled ? 1 : 0]);
            await this.syncTriggers(tx, id);
            await grow(tx, spaceId, 'automations');
        }
        if (enabled) return this.detail(tx, spaceId, id);
        const endedRuns = await endWaitingRuns(tx, id, 'switched_off', this.now());
        return { ...(await this.detail(tx, spaceId, id)), endedRuns };
    }

    /** Refuses an automation that nothing may start: not confirmed, or without its device, folder or a role. Answers the version to run. */
    async assertReady(tx: BackendTransaction, row: AutomationRow): Promise<StoredVersion> {
        if (!isVerified(row)) throw refusal('not_verified', 'An admin has to confirm this automation first');
        const version = await versionOf(tx, row.id, row.version);
        const missing = missingPlace(version.document, await placesOf(tx, this.store, row.spaceId));
        if (missing) throw refusal('place_missing', PLACE_TEXT[missing]);
        return version;
    }

    async remove(
        tx: BackendTransaction,
        asker: AutomationAsker,
        spaceId: string,
        id: string
    ): Promise<{ automationId: string }> {
        const row = await automationOf(tx, spaceId, id);
        if (!asker.inPerson && row.verifiedVersion !== null)
            throw new BackendError('forbidden', 'Only an admin can delete an automation that was confirmed');
        const at = this.now();
        await tx.execute('UPDATE automations SET "deletedAt"=$2, enabled=0 WHERE id=$1', [id, at]);
        await this.syncTriggers(tx, id);
        await endWaitingRuns(tx, id, 'deleted', at);
        await grow(tx, spaceId, 'automations');
        return { automationId: id };
    }

    /** What a new document can name. A Space gets its statuses with the first look at its tasks, and this may be that one. */
    private async placesToName(tx: BackendTransaction, spaceId: string): Promise<SpacePlaces> {
        const space = await queryOne<{ id: string; name: string }>(tx, 'SELECT id, name FROM spaces WHERE id=$1', [
            spaceId,
        ]);
        if (space) await ensureSpace(tx, space);
        return placesOf(tx, this.store, spaceId);
    }

    private async keep(
        tx: BackendTransaction,
        asker: AutomationAsker,
        id: string,
        version: number,
        { document, names }: StoredVersion,
        fromVersion?: number
    ): Promise<void> {
        await tx.execute(
            `INSERT INTO automation_versions ("automationId", version, document, names, "savedAt", "savedBy", "fromVersion")
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [
                id,
                version,
                JSON.stringify(document),
                JSON.stringify(names),
                this.now(),
                JSON.stringify(asker.author),
                fromVersion ?? null,
            ]
        );
    }

    private async confirm(tx: BackendTransaction, asker: AutomationAsker, id: string, version: number): Promise<void> {
        const { userId, name } = asker.author;
        await tx.execute(
            'UPDATE automation_versions SET "verifiedAt"=$3, "verifiedBy"=$4 WHERE "automationId"=$1 AND version=$2',
            [id, version, this.now(), JSON.stringify({ userId, name })]
        );
        await tx.execute('UPDATE automations SET "verifiedVersion"=$2 WHERE id=$1', [id, version]);
    }

    /**
     * Makes the next times and the other triggers those of the confirmed version, or none. A schedule that did not change keeps its time. A task or event trigger only looks at
     * what happens from now on, so nothing starts here.
     */
    private async syncTriggers(tx: BackendTransaction, id: string): Promise<void> {
        const row = (await queryOne<AutomationRow>(tx, 'SELECT * FROM automations WHERE id=$1', [id]))!;
        const old = await queryAll<{ schedule: string; nextAt: number }>(
            tx,
            'SELECT schedule, "nextAt" FROM automation_schedules WHERE "automationId"=$1 ORDER BY position',
            [id]
        );
        for (const table of ['automation_schedules', 'automation_task_triggers', 'automation_event_triggers'])
            await tx.execute(`DELETE FROM ${table} WHERE "automationId"=$1`, [id]);
        if (!row.enabled || row.deletedAt !== null || !isVerified(row)) return;
        const { document } = await versionOf(tx, id, row.version);
        for (const [position, trigger] of document.triggers.entries()) {
            if (trigger.type === 'task')
                await tx.execute(
                    'INSERT INTO automation_task_triggers ("automationId", position, "spaceId", conditions) VALUES ($1,$2,$3,$4)',
                    [id, position, row.spaceId, JSON.stringify(trigger.when)]
                );
            if (trigger.type === 'event')
                await tx.execute(
                    `INSERT INTO automation_event_triggers ("automationId", position, "spaceId", "connectionId", event, conditions, who)
                     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                    [
                        id,
                        position,
                        row.spaceId,
                        trigger.connection,
                        trigger.on,
                        JSON.stringify(idsOf(trigger.when ?? {})),
                        JSON.stringify(whoOf(trigger.who_can_start)),
                    ]
                );
            if (!isSchedule(trigger)) continue;
            const schedule = canonicalJson(trigger);
            const nextAt = old.find(each => each.schedule === schedule)?.nextAt ?? firstTime(trigger, this.now());
            if (nextAt === null) continue;
            await tx.execute(
                'INSERT INTO automation_schedules ("automationId", position, schedule, "nextAt") VALUES ($1,$2,$3,$4)',
                [id, position, schedule, nextAt]
            );
        }
    }

    private async isTaken(tx: BackendTransaction, spaceId: string, name: string, own?: string): Promise<boolean> {
        const other = await queryOne<{ id: string }>(
            tx,
            'SELECT id FROM automations WHERE "spaceId"=$1 AND "nameKey"=$2 AND "deletedAt" IS NULL',
            [spaceId, keyOf(name)]
        );
        return other !== null && other.id !== own;
    }

    private async assertNameFree(tx: BackendTransaction, spaceId: string, name: string, own?: string): Promise<void> {
        if (await this.isTaken(tx, spaceId, name, own))
            throw refusal('name_taken', 'Another automation of the Space has this name');
    }
}

/** What is compared: a name from the service can change, and what it stands for does not. */
const idsOf = (when: AutomationEventConditions): Record<string, string[]> =>
    Object.fromEntries(Object.entries(when).map(([field, values]) => [field, values.map(integrationValueId)]));
const whoOf = (who: AutomationWhoCanStart = 'team') =>
    typeof who === 'string' ? who : { people: who.people.map(({ id }) => id) };

const keyOf = (name: string) => name.trim().normalize('NFKC').toLowerCase();

export const stepsOf = (document: AutomationDocument) => flattenAutomationSteps(document.flow);
