import type { BackendRequestLimits } from './http/accountLimits';

const DEFAULT_TEXT_QUOTA_BYTES = 256 * 1024 ** 2;
const DEFAULT_READS_PER_MINUTE = 1200;
const DEFAULT_WRITES_PER_MINUTE = 300;
const DEFAULT_MACHINES_PER_ACCOUNT = 5;

/** A limit from the environment: a nonnegative integer, where 0 turns the limit off. */
export function readLimit(env: NodeJS.ProcessEnv, key: string, fallback: number, unit = ' in bytes'): number {
    const value = env[key];
    if (value === undefined) return fallback;
    const limit = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit))
        throw new Error(`${key} must be a nonnegative integer${unit}`);
    return limit;
}

/** What one Organization may store as text, how often one account may call the API and how many machines it may have. Off unless anyone can register. */
export function readBackendLimits(
    env: NodeJS.ProcessEnv,
    publicCloud: boolean
): { textLimitBytes: number | null; machineLimit: number | null; requestLimits: BackendRequestLimits } {
    const count = (key: string, fallback: number) => readLimit(env, key, publicCloud ? fallback : 0, '') || null;
    return {
        textLimitBytes:
            readLimit(env, 'CLOWDY_BACKEND_TEXT_QUOTA_BYTES', publicCloud ? DEFAULT_TEXT_QUOTA_BYTES : 0) || null,
        machineLimit: count('CLOWDY_BACKEND_MACHINES_PER_ACCOUNT', DEFAULT_MACHINES_PER_ACCOUNT),
        requestLimits: {
            readsPerMinute: count('CLOWDY_BACKEND_READS_PER_MINUTE', DEFAULT_READS_PER_MINUTE),
            writesPerMinute: count('CLOWDY_BACKEND_WRITES_PER_MINUTE', DEFAULT_WRITES_PER_MINUTE),
        },
    };
}
