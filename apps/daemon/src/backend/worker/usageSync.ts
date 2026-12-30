import { createHash } from 'node:crypto';
import { DEFAULT_CLOUD_BACKEND_URL, isUsageName, USAGE_SYNC_LIMITS } from '@clowdy/protocol';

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

/** Sends the usage totals of this device to Clowdy Cloud, and to no other backend, while the account keeps them there. */
export class UsageSync {
    readonly #store: Store;
    readonly #worker: WorkerStore;
    readonly #cloudOrigin: string;
    #timer: ReturnType<typeof setTimeout> | undefined;
    #running: Promise<void> | undefined;
    #isStopped = false;

    constructor(store: Store, worker: WorkerStore, cloudUrl = process.env.CLOWDY_CLOUD_URL?.trim()) {
        this.#store = store;
        this.#worker = worker;
        this.#cloudOrigin = new URL(cloudUrl || DEFAULT_CLOUD_BACKEND_URL).origin;
    }

    start(): void {
        this.#schedule(START_DELAY_MS);
    }

    /** A request on its way is not waited for: nothing is read from the stores after it. */
    stop(): void {
        this.#isStopped = true;
        clearTimeout(this.#timer);
    }

    /** Sends what the cloud does not have yet. Never throws: the next time tries again. */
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
            if (new URL(membership.url).origin !== this.#cloudOrigin) continue;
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
                console.warn('[clowdy] Clowdy Cloud refused usage totals:', error.message);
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
