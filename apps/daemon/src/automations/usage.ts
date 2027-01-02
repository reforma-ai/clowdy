import { getStoredAutomationRun, setAutomationStepUsage } from '../db/automationRuns';
import { getChat } from '../db/chats';

import type { AutomationStepRun, AutomationUsage } from '@clowdy/protocol';
import type { StoredAutomationRun } from '../db/automationRuns';
import type { CountedUsage } from '../runs/service';
import type { Store } from '../store';

/**
 * Adds what an agent used to the step it worked for: the one of its chat, or of the nearest chat above it, so a thread an agent opened counts for that agent and a step
 * that is a thread counts for itself. It runs in the transaction that counts it for the Usage page, so the two cannot differ.
 */
export function countStepUsage(store: Store, chatId: string | undefined, usage: CountedUsage): void {
    for (let id = chatId; id !== undefined; ) {
        const chat = getChat(store.db, id);
        if (!chat) return;
        const stored = chat.automationRunId ? getStoredAutomationRun(store.db, chat.automationRunId) : undefined;
        const step = stored && stepOfChat(stored, id);
        if (step) {
            setAutomationStepUsage(store.db, stored.run.id, step.stepId, added(step.usage, usage));
            return;
        }
        id = chat.parentChatId;
    }
}

/** A chat can serve several steps, one after another: the open one, or else the one that began last. */
function stepOfChat({ run, runtimeState }: StoredAutomationRun, chatId: string): AutomationStepRun | undefined {
    const active = Object.values(runtimeState.activeSteps).find(step => step.chatId === chatId);
    return (
        run.steps.find(({ stepId }) => stepId === active?.stepId) ??
        run.steps.filter(step => step.chatId === chatId).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
    );
}

function added(before: AutomationUsage | undefined, usage: CountedUsage): AutomationUsage {
    return {
        inputTokens: (before?.inputTokens ?? 0) + (usage.inputTokens ?? 0),
        cacheReadTokens: (before?.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0),
        outputTokens: (before?.outputTokens ?? 0) + (usage.outputTokens ?? 0),
        costUsd: (before?.costUsd ?? 0) + (usage.costUsd ?? 0),
        // Some agents tell tokens and no cost.
        ...((before?.incomplete || usage.costUsd === undefined) && { incomplete: true }),
    };
}
