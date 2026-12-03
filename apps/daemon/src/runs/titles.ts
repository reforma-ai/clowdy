import { getChat } from '../db/chats';
import { firstUserItem } from '../db/items';
import { firstWords, isFirstWords, saveChat, titleFrom } from '../domain/chats';
import { startsLikeFirstMessage } from './prompts';

import type { Chat, Run, StreamItemBody } from '@clowdy/protocol';
import type { SessionTitle } from '../engine/types';
import type { Store } from '../store';

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The chat an orchestrator answers. */
export function chatOf(store: Store, run: Run): Chat | undefined {
    return run.role === 'orchestrator' && run.chatId ? getChat(store.db, run.chatId) : undefined;
}

/** The first message of a chat still named by its fallback, not by the person or the agent. */
export function unnamedMessage(store: Store, run: Run, chat: Chat) {
    const first = firstUserItem(store.db, run.id)?.body;

    return first?.kind === 'user' && isFirstWords(chat.title, first) ? first : undefined;
}

/**
 * Whether a title is only a message the agent was sent, which Codex gives as the title of a session until its own is ready: the message of this turn, or the first one of the
 * conversation, which every first message starts with the entry line (in its tag, or bare as it was before the tag), so no name an agent made of it can start the same way. A title
 * cut with an ellipsis, or shorter than the message, is the start of it: it is the head that is compared.
 */
function echoesPrompt(title: string, text: string): boolean {
    const head = title.replace(/(…|\.{3})$/u, '').trimEnd();

    return head.length > 0 && (startsLikeFirstMessage(head) || squash(text).startsWith(head));
}

/** What Clowdy's own text always carried, and a title made from it does too: the product's name, in the tags and in `clowdy:` as well. */
const CLOWDY_WORD = /clowdy/i;

/** Whether a title of the agent is polluted by Clowdy's own text, which the person did not write: it names Clowdy and the person's first message does not. */
function namesClowdy(title: string, first: { text: string }): boolean {
    return CLOWDY_WORD.test(title) && !CLOWDY_WORD.test(first.text);
}

/**
 * Names the chat of a run `title`, unless it was named meanwhile (by the person, by a task, or by an earlier title): only a chat that still has the first words of its
 * message for a name takes one. `refuses` may turn the title down for the first message it would replace.
 */
export function nameChat(
    store: Store,
    run: Run,
    title: string,
    refuses?: (first: Extract<StreamItemBody, { kind: 'user' }>) => boolean
): boolean {
    return store.tx(() => {
        const chat = chatOf(store, run);
        const first = chat && unnamedMessage(store, run, chat);

        if (!chat || !first || refuses?.(first)) {
            return false;
        }

        // The chat keeps its place in the order of activity: a name that arrives late is no new message.
        if (chat.title !== title) {
            saveChat(store, { ...chat, title });
        }

        return true;
    });
}

/**
 * Takes the title an agent gave a chat's orchestrator, unless it is the message again, or names Clowdy when the person's own message does not, or the chat was named meanwhile (by the
 * person, or by an earlier title). A title that is refused ends nothing: the agent may give a better one, and the generator may still name the chat.
 */
function takeTitle(store: Store, run: Run, given: string, prompt: string): boolean {
    const title = titleFrom(squash(given));

    if (!title || echoesPrompt(title, prompt)) {
        return false;
    }

    return nameChat(
        store,
        run,
        title,
        first =>
            namesClowdy(title, first) ||
            // Do not let a provider echoing the raw message restore the URL the fallback skipped.
            (firstWords(first) !== titleFrom(first.text) && echoesPrompt(title, first.text))
    );
}

/**
 * What a turn of this run does about the title its agent gives the session, the same for every agent. A chat's orchestrator takes the first title its agent gives that passes the
 * checks of `takeTitle`, while the chat still has the first words of its message for a name; `onSettled` says the turn is over, and with it the agent's wait for a title of its own,
 * and none was taken. Any other session is told to keep the title the chat has, so the agent spends no model call on a name nobody will use: a chat the person renamed, one named for
 * its task, one a title was taken for. The engine tells a new session from one that continues, which has its title already, and sends nothing to an agent that does not say in
 * `initialize` that it takes a title (`sessionCapabilities.title`).
 */
export function sessionTitle(store: Store, run: Run, prompt: string, onSettled: () => void): SessionTitle | undefined {
    const chat = chatOf(store, run);

    if (!chat) {
        return undefined;
    }

    return unnamedMessage(store, run, chat)
        ? { onTitle: title => takeTitle(store, run, title, prompt), onSettled }
        : { keep: chat.title };
}
