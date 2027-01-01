/** The configured run caps on an execution device, before provider backoff and project limits. */
export interface RunConcurrency {
    maxRuns: number;
    maxRunsPerProvider: number;
}

export const DEFAULT_RUN_CONCURRENCY: Readonly<RunConcurrency> = {
    maxRuns: 12,
    maxRunsPerProvider: 6,
};

export const RUN_CONCURRENCY_MAX = Number.MAX_SAFE_INTEGER;
