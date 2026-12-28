import { BACKEND_IDEMPOTENCY_KEY_HEADER, BACKEND_IDEMPOTENCY_KEY_PATTERN } from '@clowdy/protocol';
import { z } from 'zod';

import { digest } from './crypto';
import { databaseNumber } from './database';
import { BackendError } from './errors';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from './database';

export const IDEMPOTENCY_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const IDEMPOTENCY_CLEANUP_INTERVAL_MS = 60_000;
/** Answers kept for one person's own notes. Those of a Space count against the text quota of its Organization. */
const MAX_PERSONAL_ANSWERS = 200;

export const idempotencyKeySchema = z.string().regex(BACKEND_IDEMPOTENCY_KEY_PATTERN);

function validateKey(value: unknown, label: string): string {
    if (typeof value !== 'string' || !BACKEND_IDEMPOTENCY_KEY_PATTERN.test(value)) {
        throw new BackendError('invalid', `${label} must be 1 to 128 safe ASCII characters`);
    }
    return value;
}

/** Extracts and validates the optional `Idempotency-Key` HTTP header. */
export function parseIdempotencyHeader(request: Request): string | undefined {
    if (!request.headers.has(BACKEND_IDEMPOTENCY_KEY_HEADER)) return undefined;
    return validateKey(request.headers.get(BACKEND_IDEMPOTENCY_KEY_HEADER), 'Idempotency-Key header');
}

/** Deterministic JSON encoding with sorted object keys and undefined object properties omitted. */
export function canonicalJson(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value))
        return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
        .filter(key => record[key] !== undefined)
        .sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function principalKey(actor: BackendPrincipal): string {
    if (actor.kind === 'client') return `user:${actor.userId}`;
    if (actor.kind === 'worker') return `machine:${actor.machineId}`;
    return 'admin';
}

interface IdempotencyRow {
    route: string;
    requestHash: string;
    response: string;
    expiresAt: number | bigint;
}

export interface IdempotencyRunOptions<T> {
    scope: string;
    actor: BackendPrincipal;
    key: string | undefined;
    route: string;
    payload: unknown;
    work: () => Promise<T>;
}

/**
 * Persistent idempotency ledger for backend write routes. Runs inside the caller's write transaction so cached responses commit
 * or roll back atomically with the underlying mutation.
 */
export class BackendIdempotency {
    private nextCleanup = 0;
    private readonly repeats = new WeakSet<BackendTransaction>();

    /** Whether the transaction only gave a stored answer again, so nothing was written. */
    repeated(tx: BackendTransaction): boolean {
        return this.repeats.has(tx);
    }

    /** Combines and validates the optional header and body idempotency keys. */
    resolveKey(headerKey: string | undefined, bodyKey: unknown): string | undefined {
        const fromHeader = headerKey === undefined ? undefined : validateKey(headerKey, 'Idempotency-Key header');
        const fromBody = bodyKey === undefined ? undefined : validateKey(bodyKey, 'idempotencyKey');
        if (fromHeader !== undefined && fromBody !== undefined && fromHeader !== fromBody) {
            throw new BackendError('invalid', 'Idempotency-Key header does not match idempotencyKey');
        }
        return fromHeader ?? fromBody;
    }

    async run<T>(tx: BackendTransaction, options: IdempotencyRunOptions<T>): Promise<T> {
        const { scope, actor, key, route, payload, work } = options;
        if (!key) return await work();

        const now = Date.now();
        if (now >= this.nextCleanup) {
            await tx.execute('DELETE FROM idempotency_keys WHERE "expiresAt" <= $1', [now]);
            this.nextCleanup = now + IDEMPOTENCY_CLEANUP_INTERVAL_MS;
        }

        const principal = principalKey(actor);
        const hash = digest(canonicalJson(payload));
        const existing = await tx.one<IdempotencyRow>(
            'SELECT route, "requestHash", response, "expiresAt" FROM idempotency_keys WHERE scope=$1 AND "principalKey"=$2 AND key=$3',
            [scope, principal, key]
        );
        if (existing && databaseNumber(existing.expiresAt) > now) {
            if (existing.route !== route || existing.requestHash !== hash) {
                throw new BackendError('conflict', 'Idempotency key was already used for a different request');
            }
            this.repeats.add(tx);
            return JSON.parse(existing.response) as T;
        }

        const result = await work();
        const expiresAt = now + IDEMPOTENCY_KEY_TTL_MS;
        await tx.execute(
            `INSERT INTO idempotency_keys (scope, "principalKey", key, route, "requestHash", response, "createdAt", "expiresAt")
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
            ON CONFLICT(scope, "principalKey", key) DO UPDATE SET
                route=excluded.route,
                "requestHash"=excluded."requestHash",
                response=excluded.response,
                "createdAt"=excluded."createdAt",
                "expiresAt"=excluded."expiresAt"`,
            [scope, principal, key, route, hash, JSON.stringify(result), now, expiresAt]
        );
        if (!scope.startsWith('space:'))
            await tx.execute(
                `DELETE FROM idempotency_keys WHERE scope=$1 AND "createdAt"<(
                    SELECT "createdAt" FROM idempotency_keys WHERE scope=$1 ORDER BY "createdAt" DESC LIMIT 1 OFFSET ${MAX_PERSONAL_ANSWERS - 1}
                )`,
                [scope]
            );
        return result;
    }
}
