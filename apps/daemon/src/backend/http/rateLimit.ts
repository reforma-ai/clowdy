import { BackendError } from '../errors';

export const AUTH_RATE_WINDOW_MS = 60_000;
export const AUTH_RATE_PEER_LIMIT = 300;
export const AUTH_RATE_ACCOUNT_LIMIT = 60;
const AUTH_RATE_MAX_BUCKETS = 10_000;

interface SharedRouteLimit {
    bucket: string;
    peer: number;
    network: number;
}

/**
 * Sign-in routes that count against one server-wide limit. One peer gets a part of that limit, and so does the wider
 * network of an IPv6 peer, so a single client cannot use it up and close the route for everyone.
 */
const SHARED_ROUTE_PEER_LIMITS: Readonly<Record<string, SharedRouteLimit>> = {
    '/auth/login': { bucket: 'login', peer: 20, network: 40 },
    '/auth/desktop/start': { bucket: 'desktop-start', peer: 15, network: 30 },
    '/auth/invitations/register': { bucket: 'invitation-register', peer: 15, network: 20 },
    '/auth/register/start': { bucket: 'register', peer: 15, network: 20 },
    '/auth/register/complete': { bucket: 'register', peer: 15, network: 20 },
};

export function sharedRouteLimit(method: string, pathname: string): SharedRouteLimit | undefined {
    return method === 'POST' && Object.hasOwn(SHARED_ROUTE_PEER_LIMITS, pathname)
        ? SHARED_ROUTE_PEER_LIMITS[pathname]
        : undefined;
}

/** Shared across listeners, bounded even when identifiers are continually replaced. */
export class BackendAuthRateLimiter {
    private readonly buckets = new Map<string, { count: number; until: number }>();

    consume(key: string, limit: number, now = Date.now()): void {
        let bucket = this.buckets.get(key);
        if (!bucket || bucket.until <= now) {
            if (this.buckets.size >= AUTH_RATE_MAX_BUCKETS) {
                // Evict expired entries first, then the oldest reservation.
                for (const [id, value] of this.buckets) if (value.until <= now) this.buckets.delete(id);
                if (this.buckets.size >= AUTH_RATE_MAX_BUCKETS) this.buckets.delete(this.buckets.keys().next().value!);
            }
            bucket = { count: 0, until: now + AUTH_RATE_WINDOW_MS };
            this.buckets.set(key, bucket);
        }
        if (++bucket.count > limit) throw new BackendError('rate_limited');
    }
}
