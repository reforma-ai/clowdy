import type { UsageTotals } from '@clowdy/protocol';

export const USAGE_COUNTS = [
    'inputTokens',
    'cacheInputTokens',
    'cacheReadTokens',
    'outputTokens',
    'costUsd',
    'chats',
    'threads',
    'messages',
    'runs',
    'worktrees',
    'pullRequests',
    'agentPullRequests',
] as const satisfies readonly (keyof UsageTotals)[];

export function addUsage(total: Partial<UsageTotals>, part: Partial<UsageTotals>): void {
    for (const count of USAGE_COUNTS) total[count] = (total[count] ?? 0) + (part[count] ?? 0);
}
