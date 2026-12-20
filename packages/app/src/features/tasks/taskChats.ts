import { ancestorChats, chatOfRun } from '../agents/agentTree';

import type { Chat, ChatId, Run } from '@clowdy/protocol';

/** One line of a task's Chats section. */
export interface TaskChatRow {
    chat: Chat;
    /** The chat's orchestrator, when the task is assigned to it: the agent that works on the task, or did. Absent for a chat that only created the task. */
    run: Run | undefined;
    /** How many chats of the section sit above this one (a thread is drawn below its parent): 0 for a chat at the top. */
    depth: number;
}

const byAge = (a: Chat, b: Chat) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/**
 * The chats of a task, drawn the way the Agents list draws them: a thread sits below the nearest chat above it that is on the task too, and the oldest comes first,
 * so the chat that made the task reads before the thread that did the work. A chat is on the task for one of three reasons: it created the task, the task was started in
 * it (a chat of its own), or a thread was started on the task. The last two give the chat an orchestrator assigned to the task (`taskRuns`), which is what
 * "works on it" means, so a chat the links do not name but whose orchestrator is assigned is listed too.
 */
export function taskChatRows(
    linked: readonly Chat[],
    taskRuns: readonly Run[],
    chats: ReadonlyMap<ChatId, Chat>
): TaskChatRow[] {
    const members = new Map<ChatId, Chat>(linked.map(chat => [chat.id, chat]));
    const runOf = new Map<ChatId, Run>();
    const all = [...chats.values()];

    for (const run of taskRuns) {
        const chat = chatOfRun(all, run);

        if (!chat) continue;

        members.set(chat.id, chat);
        runOf.set(chat.id, run);
    }

    const below = new Map<ChatId | null, Chat[]>();

    for (const chat of [...members.values()].sort(byAge)) {
        const parent = ancestorChats(chats, chat.id).find(({ id }) => id !== chat.id && members.has(id));
        const key = parent?.id ?? null;

        below.set(key, [...(below.get(key) ?? []), chat]);
    }

    const rows: TaskChatRow[] = [];
    const listed = new Set<ChatId>();
    const walk = (parent: ChatId | null, depth: number) => {
        for (const chat of below.get(parent) ?? []) {
            if (listed.has(chat.id)) continue;

            listed.add(chat.id);
            rows.push({ chat, run: runOf.get(chat.id), depth });
            walk(chat.id, depth + 1);
        }
    };

    walk(null, 0);

    // A parent cycle (corrupt data) leaves chats with no way down from the top: they are listed flat rather than lost.
    for (const chat of [...members.values()].sort(byAge)) {
        if (!listed.has(chat.id)) rows.push({ chat, run: runOf.get(chat.id), depth: 0 });
    }

    return rows;
}
