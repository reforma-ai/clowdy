/** Version of the negotiated backend-owned execution grant lease protocol on the workspace worker tunnel. */
export const WORKSPACE_EXECUTION_GRANT_VERSION = 1;

/** Bounded quota ceilings for active execution grants on a relay instance. */
export const MAX_EXECUTION_GRANTS_TOTAL = 256;
export const MAX_EXECUTION_GRANTS_PER_PEER = 32;
export const MAX_EXECUTION_GRANTS_PER_ACTOR = 16;

/** Bounded execution grant TTL limits (milliseconds). */
export const EXECUTION_GRANT_MIN_TTL_MS = 10_000;
export const EXECUTION_GRANT_DEFAULT_TTL_MS = 30 * 60_000;
export const EXECUTION_GRANT_MAX_TTL_MS = 2 * 60 * 60_000;

/** Maximum time the worker waits for a `grant-acquire` or `grant-check` answer from the relay. */
export const EXECUTION_GRANT_RPC_TIMEOUT_MS = 5_000;

export type ExecutionGrantDenialReason =
    | 'unsupported'
    | 'invalid'
    | 'not_found'
    | 'forbidden'
    | 'limit_exceeded'
    | 'expired'
    | 'revoked'
    | 'peer_closed';

const OPAQUE_CLIENT_ID = /^cli_[0-9a-f]{32}$/;
const SPACE_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** Negotiates execution grant protocol support between relay and worker (`0` when unsupported). */
export function negotiateExecutionGrantVersion(offered: unknown): number {
    return typeof offered === 'number' && Number.isInteger(offered) && offered >= 1
        ? Math.min(WORKSPACE_EXECUTION_GRANT_VERSION, offered)
        : 0;
}

/** Validates a backend-derived opaque originating client identity (`cli_<32-hex>`). */
export function isOpaqueClientId(value: unknown): value is string {
    return typeof value === 'string' && OPAQUE_CLIENT_ID.test(value);
}

/** Validates a Space identifier carried in execution grant control frames. */
export function isExecutionGrantSpaceId(value: unknown): value is string {
    return typeof value === 'string' && SPACE_ID.test(value);
}

/** Clamps a requested execution grant TTL to `[minMs, maxMs]`, returning `null` if invalid. */
export function resolveExecutionGrantTtlMs(
    requested: unknown,
    options?: { minMs?: number; maxMs?: number; defaultMs?: number }
): number | null {
    const minMs = options?.minMs ?? EXECUTION_GRANT_MIN_TTL_MS;
    const maxMs = options?.maxMs ?? EXECUTION_GRANT_MAX_TTL_MS;
    const defaultMs = Math.min(maxMs, Math.max(minMs, options?.defaultMs ?? EXECUTION_GRANT_DEFAULT_TTL_MS));
    if (requested === undefined) return defaultMs;
    if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) return null;
    return Math.min(maxMs, Math.max(minMs, Math.floor(requested)));
}
