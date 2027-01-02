import { isTerminalAutomationRunState, MAX_AUTOMATION_COPY_TEXT, parsePullRequestUrl } from '@clowdy/protocol';

import {
    countAutomationMessages,
    hasAutomationMessage,
    hasHeardOfCommit,
    insertAutomationMessage,
} from '../db/automationMessages';
import { getStoredAutomationRun } from '../db/automationRuns';
import { listChatPullRequestLinks } from '../db/chatPullRequests';
import { getChat } from '../db/chats';
import { listCiRuns } from '../db/ciRuns';
import { rootChatOf } from '../domain/chats';
import { MAX_CI_WAKES } from '../runs/ciRuns';
import { sendMessage } from '../runs/messages';
import { eventMessagePrompt } from './prompts';
import { chatIdsOfSteps } from './report';

import type { AutomationRun, AutomationRunMessage, AutomationRunMessaged, Chat } from '@clowdy/protocol';
import type { Services } from '../commands';
import type { Store } from '../store';

/** An agent that writes the tag itself, with the account of a person, would go on for ever. */
const MAX_TAGS = 30;

const samePage = (one: string, other: string) => {
    const [a, b] = [one, other].map(url => parsePullRequestUrl(url));
    return a && b ? a.repo.toLowerCase() === b.repo.toLowerCase() && a.number === b.number : one === other;
};

/** The chat that a message is for: the one that made the subject, or else the one the run works in. */
function chatFor(store: Store, { rootChatId, steps }: AutomationRun, url: string): Chat | undefined {
    const chats = [...chatIdsOfSteps(store.db, steps)];
    const maker = chats.find(id => listChatPullRequestLinks(store.db, id).some(link => samePage(link.url, url)));
    const id = maker ?? rootChatId ?? steps.findLast(({ chatId }) => chatId)?.chatId;
    return id === undefined ? undefined : getChat(store.db, id);
}

/** Whether this device reads the checks of the pull request itself, and then tells the chat itself. */
const readsChecks = (store: Store, chat: Chat, url: string) =>
    listCiRuns(store.db, rootChatOf(store, chat).id).some(
        ({ target, snapshot }) => snapshot !== undefined && samePage(target, url)
    );

/**
 * Gives a message from a connected service to the chat that is responsible, as the next turn. It is written down with the message itself, so one that Cloud sends again is
 * known. Whoever asks has checked that the run is Cloud's own.
 */
export function takeMessage(services: Services, message: AutomationRunMessage): AutomationRunMessaged {
    const { store, automations } = services;
    const { messageId, runId, kind, isForOpenRun, by, outsider, title, url, text = '', commit } = message;
    return store.tx((): AutomationRunMessaged => {
        if (hasAutomationMessage(store.db, runId, messageId)) return { taken: true };
        const stored = getStoredAutomationRun(store.db, runId);
        if (!stored) return { taken: false, reason: 'gone' };
        const { run } = stored;
        const isOver =
            isTerminalAutomationRunState(run.state) || run.state === 'stopping' || run.cancelRequestedAt !== undefined;
        if (isForOpenRun && isOver) return { taken: false, reason: 'gone' };
        const chat = chatFor(store, run, url);
        if (!chat) return { taken: false, reason: isOver ? 'gone' : 'later' };
        if (chat.archivedAt !== undefined) return { taken: false, reason: 'gone' };
        if (kind === 'checks') {
            const isHeard = commit !== undefined && hasHeardOfCommit(store.db, chat.id, commit);
            const isEnough = countAutomationMessages(store.db, chat.id, kind) >= MAX_CI_WAKES;
            if (isHeard || isEnough || readsChecks(store, chat, url)) return { taken: true };
        } else if (countAutomationMessages(store.db, chat.id, kind) >= MAX_TAGS)
            return { taken: false, reason: 'limit' };

        insertAutomationMessage(store.db, {
            messageId,
            runId,
            chatId: chat.id,
            kind,
            ...(commit !== undefined && { commit }),
            at: Date.now(),
        });
        sendMessage(services, chat.id, {
            text: kind === 'checks' ? title : text.slice(0, MAX_AUTOMATION_COPY_TEXT) || title,
            content: eventMessagePrompt(run, message),
            mode: 'queue',
            from:
                kind === 'checks'
                    ? { kind: 'ci', title, url, state: 'failed' }
                    : { kind: 'event', ...(by && { by }), title, url },
        });
        // The word of the team counts as that of a person for a step that waits for one.
        if (kind === 'tag' && !outsider) automations.goOn(chat.id);
        return { taken: true };
    });
}
