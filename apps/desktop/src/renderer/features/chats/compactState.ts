import { canCompactChat } from './chatProvider';

import type { AgentInfo, Chat, Run } from '@clowdy/protocol';

/** What the ring in the message box and the Context row of the summary say of compacting the chat's context. */
export interface CompactState {
    /** The chat's agent has a command that compacts its conversation. */
    available: boolean;
    /** A compact is waiting in the chat's queue. */
    queued: boolean;
    /** The words of the hint under the reading: what a press does, or that it is queued. None while the agent cannot compact. */
    hint?: string;
    /** Why a press does nothing, while the agent cannot compact. */
    reason?: string;
}

export const COMPACT_HINT = 'Click to summarize';
export const COMPACT_QUEUED_HINT = 'Summary queued';
export const COMPACT_OFF_REASON = "This agent can't summarize the context";

/** Whether Compact is available for the chat and what it says, the one answer the ring and the summary's Context row go by. */
export function compactState(chat: Chat, run: Run | undefined, agents: readonly AgentInfo[]): CompactState {
    const available = canCompactChat(chat, run, agents);
    const queued = chat.queue?.some(item => item.command === 'compact') === true;

    return available
        ? { available, queued, hint: queued ? COMPACT_QUEUED_HINT : COMPACT_HINT }
        : { available, queued, reason: COMPACT_OFF_REASON };
}
