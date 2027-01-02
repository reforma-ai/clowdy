import type { Chat } from '@clowdy/protocol';

type ChatOrigin = Pick<Chat, 'id' | 'parentChatId' | 'automationRunId'>;

/**
 * The chats that automations made on a device. They are read from the run that made them, so the lists, the search and the counters of the app never take them in.
 * A chat that such a chat started may not name the run itself, so it is known by its parent.
 */
export class AutomationChats {
    readonly #ids = new Set<string>();

    /** Whether the chat is an automation's. Remembers it, for the chats and the runs that come after it. */
    owns(chat: ChatOrigin): boolean {
        if (this.#ids.has(chat.id)) return true;
        if (chat.automationRunId === undefined && !(chat.parentChatId && this.#ids.has(chat.parentChatId)))
            return false;
        this.#ids.add(chat.id);
        return true;
    }

    ownsRun(run: { chatId?: string }): boolean {
        return run.chatId !== undefined && this.#ids.has(run.chatId);
    }

    /** The chats of people, whatever order the list has parents and their threads in. */
    without<T extends ChatOrigin>(chats: readonly T[]): T[] {
        let rest = [...chats];
        let count: number;
        do {
            count = rest.length;
            rest = rest.filter(chat => !this.owns(chat));
        } while (rest.length !== count);
        return rest;
    }
}
