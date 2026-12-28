import { queryOne } from '../database';
import { BackendError } from '../errors';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendDatabase } from '../database';

const WINDOW_MS = 60_000;
/** Accounts are known by then, so this only bounds the memory of a very busy server. */
const MAX_BUCKETS = 200_000;
/** Requests that weigh as much as several ordinary writes: an import may bring 32 MB, and a Space that moves is measured. */
const COSTS: readonly (readonly [method: string, route: RegExp, cost: number])[] = [
    ['POST', /^\/v1\/spaces\/[^/]+\/import$/, 30],
    ['PATCH', /^\/v1\/spaces\/[^/]+$/, 10],
];
/** Chats and linked tasks in a machine's report that weigh as much as one write. */
const ENTRIES_PER_WRITE = 50;

export interface BackendRequestLimits {
    /** `null` counts nothing. */
    readsPerMinute: number | null;
    writesPerMinute: number | null;
}

/**
 * How often one account may call the API, with all its windows and machines together. The administrative credential has no
 * limit. Requests forwarded to a machine are bounded by the tunnel instead, and the live connection of a machine by itself.
 */
export class BackendAccountLimits {
    private readonly buckets = new Map<string, { used: number; until: number }>();

    constructor(private readonly limits: BackendRequestLimits = { readsPerMinute: null, writesPerMinute: null }) {}

    /** Counts one request of the caller; a machine counts as its owner. */
    async request(db: BackendDatabase, actor: BackendPrincipal, method: string, path: string): Promise<void> {
        if (actor.kind === 'admin' || this.limitOf(method) === null) return;
        if (actor.kind === 'client') return this.user(actor.userId, method, path);
        const machine = await db.read(tx =>
            queryOne<{ ownerUserId: string }>(tx, 'SELECT "ownerUserId" FROM machines WHERE id=$1', [actor.machineId])
        );
        if (machine) this.user(machine.ownerUserId, method, path);
    }

    user(userId: string, method: string, path: string): void {
        const limit = this.limitOf(method);
        const read = isRead(method);
        const cost = COSTS.find(([verb, route]) => verb === method && route.test(path))?.[2] ?? 1;
        if (limit !== null && !this.take(`${read ? 'read' : 'write'}:${userId}`, limit, cost))
            throw new BackendError('rate_limited', 'Too many requests. Try again in a minute.', {
                key: 'daemon_too_many_requests',
            });
    }

    /**
     * Counts a message on a machine's connection, or the `entries` of a report on its chats, each with an allowance of its
     * own. False past the limit: the connection then slows down instead of failing.
     */
    worker(machineId: string, entries?: number): boolean {
        const limit = this.limits.writesPerMinute;
        if (limit === null) return true;
        if (entries === undefined) return this.take(`worker:${machineId}`, limit, 1);
        return this.take(`chats:${machineId}`, limit, Math.max(1, Math.ceil(entries / ENTRIES_PER_WRITE)));
    }

    private limitOf(method: string): number | null {
        return isRead(method) ? this.limits.readsPerMinute : this.limits.writesPerMinute;
    }

    private take(key: string, limit: number, cost: number): boolean {
        const now = Date.now();
        let bucket = this.buckets.get(key);
        if (!bucket || bucket.until <= now) {
            this.buckets.delete(key);
            // Windows are all as long, so the oldest entries expire first.
            for (const [id, { until }] of this.buckets) {
                if (until > now && this.buckets.size < MAX_BUCKETS) break;
                this.buckets.delete(id);
            }
            bucket = { used: 0, until: now + WINDOW_MS };
            this.buckets.set(key, bucket);
        }
        // A costly request passes on an unused window even when the whole limit is smaller than its cost.
        if (bucket.used > 0 && bucket.used + cost > limit) return false;
        bucket.used += cost;
        return true;
    }
}

const isRead = (method: string) => method === 'GET' || method === 'HEAD';
