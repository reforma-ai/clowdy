import { createHash } from 'node:crypto';
import { isUsageName, USAGE_SYNC_LIMITS } from '@clowdy/protocol';

import { usageRows, usageSource } from '../../db/usage';
import { addUsage, USAGE_COUNTS } from '../../domain/usage';
import { CommandError } from '../../errors';
import { backendFetch } from '../client';

import type { AccountUsageSource, UsagePeriodRecords, UsageRecord } from '@clowdy/protocol';
import type { UsageRow } from '../../db/usage';
import type { Store } from '../../store';
import type { WorkerMembership, WorkerStore } from './store';

const START_DELAY_MS = 60_000;
const INTERVAL_MS = 60 * 60_000;
/** What one request may weigh: the backend takes 256 KB. */
const MAX_BODY_BYTES = 200_000;
/** Counts added after the initial usage sync schema: older backends refuse unknown fields with `invalid`. */
const LEGACY_UNSUPPORTED_COUNTS = ['pullRequests', 'agentPullRequests'] as const;

function stripLegacyUnsupported(period: UsagePeriodRecords): UsagePeriodRecords | undefined {
    const records = period.records.flatMap(record => {
        const next = { ...record };
        for (const key of LEGACY_UNSUPPORTED_COUNTS) delete next[key];
        return USAGE_COUNTS.some(key => next[key]) ? [next] : [];
    });
    if (records.length === 0) return undefined;
    return {
        period: period.period,
        digest: createHash('sha256').update(JSON.stringify(records)).digest('hex'),
        records,
    };
}

/**
 * What leaves the device: a date, an agent, a model, counts, and the ID of a Space the backend has itself. Spaces of this device alone become one record
 * without a name, and so does a model whose name could be a path.
 */
export function usagePeriods(rows: readonly UsageRow[], spaces: ReadonlyMap<string, string>): UsagePeriodRecords[] {
    const periods = new Map<string, UsageRow[]>();
    for (const row of rows) periods.set(row.period, [...(periods.get(row.period) ?? []), row]);
    return [...periods].map(([period, parts]) => {
        let records = recordsOf(parts, spaces);
        // Far more Spaces than anyone has: the numbers matter more than the names.
        if (records.length > USAGE_SYNC_LIMITS.records) records = recordsOf(parts, new Map());
        return { period, digest: createHash('sha256').update(JSON.stringify(records)).digest('hex'), records };
    });
}

function recordsOf(parts: readonly UsageRow[], spaces: ReadonlyMap<string, string>): UsageRecord[] {
    const records = new Map<string, UsageRecord>();
    for (const part of parts) {
        const spaceId = spaces.get(part.projectId);
        const engine = part.engine && isUsageName(part.engine) ? part.engine : undefined;
        const model = part.model && isUsageName(part.model) ? part.model : undefined;
        const key = [spaceId, engine, model].join('\0');
        const record = records.get(key) ?? {
            ...(spaceId && { spaceId }),
            ...(engine && { engine }),
            ...(model && { model }),
        };
        records.set(key, record);
        addUsage(record, part);
    }
    return [...records]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([, record]) => {
            for (const count of USAGE_COUNTS) {
                // An agent can report a part of a token, which the backend does not take.
                if (count !== 'costUsd') record[count] = Math.round(record[count] ?? 0);
                if (!record[count]) delete record[count];
            }
            return record;
        });
}

/** Sends the usage totals of this device to every backend it is paired with, for the account that owns it there and as long as that account keeps them. */
export class UsageSync {
    readonly #store: Store;
    readonly #worker: WorkerStore;
    #timer: ReturnType<typeof setTimeout> | undefined;
    #running: Promise<void> | undefined;
    #isStopped = false;

    constructor(store: Store, worker: WorkerStore) {
        this.#store = store;
        this.#worker = worker;
    }

    start(): void {
        this.#schedule(START_DELAY_MS);
    }

    /** A request on its way is not waited for: nothing is read from the stores after it. */
    stop(): void {
        this.#isStopped = true;
        clearTimeout(this.#timer);
    }

    /** Sends what the backends do not have yet. Never throws: the next time tries again. */
    sync(): Promise<void> {
        this.#running ??= this.#run().finally(() => {
            this.#running = undefined;
        });
        return this.#running;
    }

    #schedule(ms: number): void {
        this.#timer = setTimeout(() => {
            void this.sync().finally(() => {
                if (!this.#isStopped) this.#schedule(INTERVAL_MS);
            });
        }, ms);
        this.#timer.unref?.();
    }

    async #run(): Promise<void> {
        for (const membership of this.#worker.memberships()) {
            if (this.#isStopped) return;
            try {
                await this.#send(membership);
            } catch (error) {
                // Offline, or a backend from before the request.
                if (error instanceof CommandError && ['unavailable', 'not_found'].includes(error.code)) continue;
                console.warn('[clowdy] Could not send the usage totals:', error);
            }
        }
    }

    async #send(membership: WorkerMembership): Promise<void> {
        const { sourceId, startedAt } = usageSource(this.#store.db);
        const path = `/v1/usage/sources/${sourceId}`;
        const known = await this.#request<AccountUsageSource>(membership, 'GET', path);
        if (!known.enabled || this.#isStopped) return;

        const spaces = new Map(
            this.#worker
                .projectLinks()
                .filter(({ backendId }) => backendId === membership.backendId)
                .map(({ projectId, spaceId }) => [projectId, spaceId])
        );
        const waiting = usagePeriods(usageRows(this.#store.db), spaces).filter(
            ({ period, digest }) => known.periods[period] !== digest
        );
        while (waiting.length > 0 && !this.#isStopped) {
            const periods = [waiting.shift()!];
            let bytes = JSON.stringify(periods[0]).length;
            while (waiting[0] && periods.length < USAGE_SYNC_LIMITS.periods) {
                bytes += JSON.stringify(waiting[0]).length;
                if (bytes > MAX_BODY_BYTES) break;
                periods.push(waiting.shift()!);
            }
            try {
                const { enabled } = await this.#request<{ enabled: boolean }>(membership, 'PUT', path, {
                    startedAt,
                    periods,
                });
                if (!enabled) return;
            } catch (error) {
                // Periods that are refused must not hold back the later ones.
                if (!(error instanceof CommandError) || error.code !== 'invalid') throw error;
                const hasNewCounts = periods.some(({ records }) =>
                    records.some(record => LEGACY_UNSUPPORTED_COUNTS.some(key => record[key]))
                );
                if (hasNewCounts) {
                    const legacy = periods.flatMap(period => {
                        const stripped = stripLegacyUnsupported(period);
                        return stripped && known.periods[stripped.period] !== stripped.digest ? [stripped] : [];
                    });
                    if (legacy.length > 0) {
                        try {
                            const { enabled } = await this.#request<{ enabled: boolean }>(membership, 'PUT', path, {
                                startedAt,
                                periods: legacy,
                            });
                            if (!enabled) return;
                            continue;
                        } catch (fallbackError) {
                            if (!(fallbackError instanceof CommandError) || fallbackError.code !== 'invalid')
                                throw fallbackError;
                            console.warn('[clowdy] A backend refused usage totals:', fallbackError.message);
                            continue;
                        }
                    } else {
                        continue;
                    }
                }
                console.warn('[clowdy] A backend refused usage totals:', error.message);
            }
        }
    }

    #request<T>(membership: WorkerMembership, method: 'GET' | 'PUT', path: string, body?: unknown): Promise<T> {
        return backendFetch<T>(
            membership,
            path,
            {},
            {
                method,
                contentType: 'application/json',
                payload: body === undefined ? undefined : JSON.stringify(body),
                unreachable: 'The collaboration backend did not answer',
            }
        );
    }
}
