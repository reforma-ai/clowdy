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
/** Routes one window tells apart, and how many of them a journal line names. */
const MAX_ROUTES = 40;
const TOP_ROUTES = 6;

interface Bucket {
    used: number;
    until: number;
    /** What the allowance went on, by route. */
    routes?: Map<string, number>;
    reported?: true;
}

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
    private readonly buckets = new Map<string, Bucket>();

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
        const kind = isRead(method) ? 'read' : 'write';
        const cost = COSTS.find(([verb, route]) => verb === method && route.test(path))?.[2] ?? 1;
        const key = `${kind}:${userId}`;
        if (limit === null || this.take(key, limit, cost, `${method} ${routeOf(path)}`)) return;
        this.report(key, `Account ${userId} used up its ${limit} ${kind}s a minute`);
        throw new BackendError('rate_limited', 'Too many requests. Try again in a minute.', {
            key: 'daemon_too_many_requests',
        });
    }

    /** Says once a window in the journal what used the allowance up: the refusals alone do not tell which client loops. */
    private report(key: string, message: string): void {
        const bucket = this.buckets.get(key);
        if (!bucket || bucket.reported) return;
        bucket.reported = true;
        const top = [...(bucket.routes ?? [])].sort((a, b) => b[1] - a[1]).slice(0, TOP_ROUTES);
        console.warn(`${message}: ${top.map(([route, used]) => `${route} ${used}`).join(', ')}`);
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

    private take(key: string, limit: number, cost: number, route?: string): boolean {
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
        if (route !== undefined) {
            bucket.routes ??= new Map();
            const name = bucket.routes.has(route) || bucket.routes.size < MAX_ROUTES ? route : 'other';
            bucket.routes.set(name, (bucket.routes.get(name) ?? 0) + cost);
        }
        return true;
    }
}

const isRead = (method: string) => method === 'GET' || method === 'HEAD';

/** The fixed words of the API's routes. Any other part of a path may be an account's own text, so it is not written down. */
const ROUTE_WORDS = new Set(
    `
        v1 accept again automation-devices automation-runs automations cancel changes check enabled retry runs verify versions ai-members approve archive assignees attach attachments audit authorizations chats claims
        client-trust code comments confirm connect controller-pairings credentials daemon decline delete-origin
        directory ensure execute folders github icon identity import installations invitations labels local-chats
        locations machine-chats machines members memberships memory merge merge-readiness mine organizations pairings physical-code
        physical-confirm-desktop physical-requests preferences preview profile push recovery redeem request requests
        resolved revision revoke revoke-others roles session sessions settings setup sources space-order spaces state stream
        summary task-attachment-usage task-retention tasks teams terminals transfer unarchive usage user users worker
    `
        .trim()
        .split(/\s+/)
);

const routeOf = (path: string) =>
    path
        .split('/', 9)
        .map(part => (part === '' || ROUTE_WORDS.has(part) ? part : ':id'))
        .join('/');
