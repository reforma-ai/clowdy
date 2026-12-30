/** The longest period `GET /v1/usage` takes in `days`. Without it the answer covers everything collected. */
export const MAX_USAGE_DAYS = 3_660;

/** What the activity journal counted. A chat, a run or a worktree that was deleted since still counts. */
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
}

export interface UsageDay extends UsageTotals {
    /** The calendar day in the time zone of the request, `2026-12-30`. */
    date: string;
}

export interface UsageModel
    extends Pick<UsageTotals, 'inputTokens' | 'cacheInputTokens' | 'cacheReadTokens' | 'outputTokens' | 'costUsd'> {
    engine?: string;
    /** The model's ID as the agent reported it. */
    model?: string;
}

export interface UsageSpace extends UsageTotals {
    projectId: string;
    /** Absent once the Space was removed from the device. */
    name?: string;
}

/** `GET /v1/usage`: the journal of one device, summed. Days, models and Spaces without activity are left out. */
export interface UsageStatistics {
    /** When this device began to collect. Nothing before it is known. */
    startedAt: number;
    days: UsageDay[];
    models: UsageModel[];
    spaces: UsageSpace[];
}

export interface UsageQuery {
    /** The last so many calendar days, today included. */
    days?: number;
    /** The IANA time zone a day is counted in. */
    timeZone: string;
}

/** Whether the text can be an IANA time zone. Whether this computer knows it is for `Intl` to say. */
export const isTimeZoneText = (value: string): boolean => /^[A-Za-z0-9_+/-]{1,64}$/.test(value);

export function parseUsageDays(value: string): number | undefined {
    if (!/^[1-9]\d{0,3}$/.test(value)) return undefined;
    const days = Number(value);
    return days <= MAX_USAGE_DAYS ? days : undefined;
}
