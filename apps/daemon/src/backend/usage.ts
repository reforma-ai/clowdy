import { isUsageName, USAGE_SYNC_LIMITS } from '@clowdy/protocol';
import { z } from 'zod';

import { sumUsage, todayIn, USAGE_COUNTS } from '../domain/usage';
import { databaseNumber } from './database';
import { BackendError } from './errors';
import { findActiveMachine } from './machines/access';

import type {
    AccountUsage,
    AccountUsageSource,
    BackendPrincipal,
    UsagePeriodRecords,
    UsageQuery,
    UsageRecord,
} from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { BackendStore } from './store';

const SCOPE = 'usage-sync';
/** All periods of all devices of an account. A device has about 100 KB after a year. */
const MAX_ACCOUNT_BYTES = 16 * 1024 * 1024;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional();
const name = z.string().refine(isUsageName).optional();

/** Everything a device can say. A field that is not here is refused, so no title, path or text gets in. */
const recordSchema = z.strictObject({
    spaceId: z
        .string()
        .regex(/^[\w-]{1,100}$/)
        .optional(),
    engine: name,
    model: name,
    ...(Object.fromEntries(USAGE_COUNTS.map(key => [key, count])) as Record<
        (typeof USAGE_COUNTS)[number],
        typeof count
    >),
    costUsd: z.number().nonnegative().optional(),
});

export const usagePeriodsSchema = z.strictObject({
    startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    periods: z
        .array(
            z.strictObject({
                period: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?$/),
                digest: z.string().regex(/^[0-9a-f]{64}$/),
                records: z.array(recordSchema).min(1).max(USAGE_SYNC_LIMITS.records),
            })
        )
        .max(USAGE_SYNC_LIMITS.periods),
});

export const usageSyncSchema = z.strictObject({ sync: z.boolean() });

/** The account a device counts for is the one that owns it. */
async function ownerOf(tx: BackendTransaction, store: BackendStore, actor: BackendPrincipal) {
    const machine =
        actor.backendId === store.backendId &&
        actor.kind === 'worker' &&
        (await findActiveMachine(tx, actor.machineId));
    if (!machine || !(await store.isActiveUser(tx, machine.ownerUserId))) throw new BackendError('forbidden');
    return { machineId: machine.id, userId: machine.ownerUserId };
}

/** The person, and nobody for them: an administrator does not see it, and neither does an agent. */
function personOf(store: BackendStore, actor: BackendPrincipal): string {
    if (actor.backendId !== store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
    return actor.userId;
}

async function isSynced(tx: BackendTransaction, userId: string): Promise<boolean> {
    const row = await tx.one<{ value: string }>('SELECT value FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2', [
        SCOPE,
        userId,
    ]);
    return row ? JSON.parse(row.value) === true : true;
}

/** What the backend has of a device, for the device to send what differs. */
export async function readUsageSource(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    sourceId: string
): Promise<AccountUsageSource> {
    const { userId } = await ownerOf(tx, store, actor);
    if (!(await isSynced(tx, userId))) return { enabled: false, periods: {} };
    const rows = await tx.all<{ period: string; digest: string }>(
        'SELECT period, digest FROM usage_periods WHERE "userId"=$1 AND "sourceId"=$2',
        [userId, sourceId]
    );
    return { enabled: true, periods: Object.fromEntries(rows.map(({ period, digest }) => [period, digest])) };
}

export async function writeUsageSource(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    sourceId: string,
    { startedAt, periods }: { startedAt: number; periods: UsagePeriodRecords[] }
): Promise<{ enabled: boolean }> {
    const { userId, machineId } = await ownerOf(tx, store, actor);
    if (!(await isSynced(tx, userId))) return { enabled: false };

    await tx.execute(
        `INSERT INTO usage_sources ("userId","sourceId","machineId","startedAt") VALUES ($1,$2,$3,$4)
         ON CONFLICT("userId","sourceId") DO UPDATE SET "machineId"=excluded."machineId", "startedAt"=excluded."startedAt"`,
        [userId, sourceId, machineId, startedAt]
    );
    for (const { period, digest, records } of periods) {
        if (period.length === 7)
            await tx.execute('DELETE FROM usage_periods WHERE "userId"=$1 AND "sourceId"=$2 AND period LIKE $3', [
                userId,
                sourceId,
                `${period}-%`,
            ]);
        await tx.execute(
            `INSERT INTO usage_periods ("userId","sourceId",period,digest,value) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT("userId","sourceId",period) DO UPDATE SET digest=excluded.digest, value=excluded.value`,
            [userId, sourceId, period, digest, JSON.stringify(records)]
        );
    }
    const { bytes } = (await tx.one<{ bytes: number | bigint | string | null }>(
        'SELECT SUM(LENGTH(value)) AS bytes FROM usage_periods WHERE "userId"=$1',
        [userId]
    ))!;
    if (Number(bytes ?? 0) > MAX_ACCOUNT_BYTES)
        throw new BackendError('invalid', 'There is no room for more usage totals');
    return { enabled: true };
}

export async function readAccountUsage(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    { days, timeZone }: UsageQuery
): Promise<AccountUsage> {
    const userId = personOf(store, actor);
    const today = todayIn(timeZone);
    if (!today) throw new BackendError('invalid', 'The time zone is not known');
    const sync = await isSynced(tx, userId);
    const sources = await tx.all<{ sourceId: string; machineId: string; startedAt: number }>(
        'SELECT "sourceId", "machineId", "startedAt" FROM usage_sources WHERE "userId"=$1 ORDER BY "sourceId"',
        [userId]
    );
    const rows = await tx.all<{ sourceId: string; period: string; value: string }>(
        'SELECT "sourceId", period, value FROM usage_periods WHERE "userId"=$1 ORDER BY period',
        [userId]
    );
    const names = new Map((await store.access.spacesOf(tx, userId)).map(space => [space.id as string, space.name]));

    return {
        sync,
        sources: sources.map(({ sourceId, machineId, startedAt }) => {
            const parts = rows
                .filter(row => row.sourceId === sourceId)
                .flatMap(({ period, value }) =>
                    (JSON.parse(value) as UsageRecord[]).map(record => ({ ...record, period }))
                );
            const { spaces, ...sums } = sumUsage(parts, { today, days }, ({ spaceId }) => spaceId ?? '');
            return {
                sourceId,
                machineId,
                startedAt: databaseNumber(startedAt),
                ...sums,
                spaces: [...spaces].map(([spaceId, total]) => {
                    const known = names.get(spaceId);
                    return { ...(spaceId && { spaceId }), ...(known !== undefined && { name: known }), ...total };
                }),
            };
        }),
    };
}

/** The person's choice for all their devices. Off also takes away what was sent before. */
export async function setUsageSync(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    sync: boolean
): Promise<{ sync: boolean }> {
    const userId = personOf(store, actor);
    await tx.execute(
        `INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,1)
         ON CONFLICT(scope,"subjectId") DO UPDATE SET value=excluded.value, revision=scoped_settings.revision+1`,
        [SCOPE, userId, JSON.stringify(sync)]
    );
    if (!sync) {
        await tx.execute('DELETE FROM usage_periods WHERE "userId"=$1', [userId]);
        await tx.execute('DELETE FROM usage_sources WHERE "userId"=$1', [userId]);
    }
    return { sync };
}
