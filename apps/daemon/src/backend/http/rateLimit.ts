import { BackendError } from '../errors';

export const AUTH_RATE_WINDOW_MS = 60_000;
export const AUTH_RATE_PEER_LIMIT = 300;
export const AUTH_RATE_ACCOUNT_LIMIT = 60;
export const AUTH_RATE_MAX_BUCKETS = 10_000;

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
