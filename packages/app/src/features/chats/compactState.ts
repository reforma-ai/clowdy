import * as m from '@clowdy/i18n/messages';

import { canCompactChat } from './chatProvider';

import type { AgentInfo, Chat, Run } from '@clowdy/protocol';

/** Whether Compact is available for the chat and what it says, the one answer the ring and the summary's Context row go by. */
export function compactState(chat: Chat, run: Run | undefined, agents: readonly AgentInfo[]) {
    const available = canCompactChat(chat, run, agents);
    const queued = chat.queue?.some(item => item.command === 'compact') === true;

    return {
        available,
        queued,
        disabledReason: queued ? m.desktop_conversation_summary_queued() : undefined,
    };
}
