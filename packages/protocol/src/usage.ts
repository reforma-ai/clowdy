/** What was counted. A chat, a run or a worktree that was deleted since still counts. */
export interface UsageTotals {
    /** Tokens sent to models, those read from the prompt cache included. */
    inputTokens: number;
    /** The part of `inputTokens` that agents reported cache use for. */
    cacheInputTokens: number;
    /** The part of `cacheInputTokens` that was read from the prompt cache. */
    cacheReadTokens: number;
    outputTokens: number;
    /** What the turns would cost at API prices, in US dollars. Only agents that report a cost add to it. */
    costUsd: number;
    /** Chats created, threads included. */
    chats: number;
    /** The part of `chats` that agents started: threads and the chats of workflows. */
    threads: number;
    /** Messages sent by users. */
    messages: number;
    /** Agent runs started: chats, threads and native sub-agents. */
    runs: number;
    worktrees: number;
    /** Pull requests and merge requests created directly in Clowdy (via UI or `clowdy git pr-create`). */
    pullRequests: number;
    /** The part of `pullRequests` opened by agents (`clowdy git pr-create`). */
    agentPullRequests: number;
}

/**
 * What was counted for one agent and model. `period` is the calendar day on the device that counted, `2026-12-30`, or the month, `2026-08`, once its days are no longer
 * kept apart: the current month and the three before it are kept by day. A count of zero is left out.
 */
export interface UsageCount extends Partial<UsageTotals> {
    period: string;
    engine?: string;
    /** The model's ID as the agent reported it. */
    model?: string;
}

/** Everything one device counted. The reader adds it up for the days it shows. */
export interface UsageJournal<Count extends UsageCount> {
    /** The random name of the device's totals. It is the same in the cloud's copy of them, so a reader can tell that both are one. */
    sourceId: string;
    /** When this device began to collect. Nothing before it is known. */
    startedAt: number;
    counts: Count[];
    /** The names of the Spaces in `counts` by their ID. One that was removed, or that the reader cannot reach, has none. */
    spaceNames: Record<string, string>;
}

/** `GET /v1/usage/counts` of a daemon. */
export type UsageStatistics = UsageJournal<UsageCount & { projectId: string }>;

/** The totals of a period for one Space, agent and model, as a device sends them to the backends it is paired with. A count of zero is left out. */
export interface UsageRecord extends Partial<UsageTotals> {
    /** A Space of the backend that gets the record. A Space of the device alone is not named. */
    spaceId?: string;
    engine?: string;
    model?: string;
}

export interface UsagePeriodRecords {
    period: string;
    /** The SHA-256 of `records`, by which the device knows later that the backend has them. */
    digest: string;
    records: UsageRecord[];
}

/**
 * Whether the name of an agent or a model may leave the device. A model can also be a file on the disk, an address on the network or a resource of a cloud account, which
 * are personal. A name has at most two slashes (`openrouter/anthropic/claude-opus-5.6`) and an `@` only before a version.
 */
export const isUsageName = (value: string): boolean =>
    /^[a-z0-9][\w.: @/[\]()+-]{0,119}$/i.test(value) &&
    !/\/\/|:\d*\/|(?:\/.*){3}|@(?!\d|latest$|default$)/.test(value) &&
    !/^(?:arn:|localhost\b|(?:users|home|root|var|opt|tmp|mnt|private|volumes|documents|downloads|desktop)\/)/i.test(
        value
    ) &&
    !/\.(?:gguf|ggml|bin|safetensors|pt|pth|onnx|mlx)$/i.test(value);

/** What the backend has of a device. Without `enabled` the account does not keep usage in the cloud, and nothing is to be sent. */
export interface AccountUsageSource {
    enabled: boolean;
    /** The digest of each period. */
    periods: Record<string, string>;
}

/** The most periods and records one request takes. */
export const USAGE_SYNC_LIMITS = { periods: 62, records: 500 };

/** The usage of every device of an account that sent it. */
export interface AccountUsage {
    /** The person's choice. While it is off, the backend keeps nothing. */
    sync: boolean;
    sources: (UsageJournal<UsageRecord & UsageCount> & { machineId: string })[];
}

export interface BackendUsageRoutes {
    /** Clients only: their own usage. */
    'GET /v1/usage/counts': { response: AccountUsage };
    /** Clients only. Switching it off deletes what the backend has. */
    'PATCH /v1/usage': { body: { sync: boolean }; response: { sync: boolean } };
    /** Machines only, for the account that owns them. */
    'GET /v1/usage/sources/:source': { response: AccountUsageSource };
    /** Machines only. A period replaces what the backend had of it, and a month its days. */
    'PUT /v1/usage/sources/:source': {
        body: { startedAt: number; periods: UsagePeriodRecords[] };
        response: { enabled: boolean };
    };
}
