import { isTerminalRunStatus } from '@clowdy/protocol';

import { plural } from './projectView';

import type { Chat, ChatId, Run, RunId } from '@clowdy/protocol';

/** Chats archived longer than this are old enough for a space to delete together. */
export const OLD_ARCHIVED_CHAT_MS = 30 * 24 * 60 * 60 * 1000;

/** What deleting the old archive of one space would do. */
export interface OldArchivedChats {
    /** The chats to delete. Each takes every thread below it. */
    chats: Chat[];
    /** Threads below `chats`, which go with them. */
    threads: number;
    /** Old archived chats left out: a chat below them is newer or still in use, or an agent there is still working. */
    kept: number;
}

type RunLink = Pick<Run, 'id' | 'parentRunId' | 'chatId' | 'status'>;

/**
 * The old archived chats of one space that can be deleted whole, as of `now`.
 * A chat counts when it was archived at least {@link OLD_ARCHIVED_CHAT_MS} ago and every chat below it was too, and no agent
 * in that tree is still working. One that was archived long ago stays when a chat below it came back or was archived later.
 */
export function oldArchivedChats(chats: readonly Chat[], runs: readonly RunLink[], now: number): OldArchivedChats {
    const cutoff = now - OLD_ARCHIVED_CHAT_MS;
    const children = new Map<ChatId, Chat[]>();

    for (const chat of chats) {
        if (chat.parentChatId === undefined) continue;

        children.set(chat.parentChatId, [...(children.get(chat.parentChatId) ?? []), chat]);
    }

    const below = new Map<ChatId, Chat[]>();

    const descendants = (id: ChatId): Chat[] => {
        const known = below.get(id);

        if (known) return known;

        const found: Chat[] = [];
        const seen = new Set<ChatId>([id]);

        for (let index = -1; index < found.length; index++) {
            const current = index < 0 ? id : found[index]!.id;

            for (const child of children.get(current) ?? []) {
                if (seen.has(child.id)) continue;

                seen.add(child.id);
                found.push(child);
            }
        }

        below.set(id, found);

        return found;
    };

    const stale = (chat: Chat) => chat.archivedAt !== undefined && chat.archivedAt <= cutoff;
    const runsById = new Map<RunId, RunLink>(runs.map(run => [run.id, run]));
    const busy = new Set<ChatId>();

    for (const run of runs) {
        if (isTerminalRunStatus(run.status)) continue;

        const chatId = chatOfRun(run, runsById);

        if (chatId) busy.add(chatId);
    }

    const clear = new Set<ChatId>();

    for (const chat of chats) {
        const tree = descendants(chat.id);

        if (!stale(chat) || tree.some(child => !stale(child))) continue;

        if (busy.has(chat.id) || tree.some(child => busy.has(child.id))) continue;

        clear.add(chat.id);
    }

    const byId = new Map(chats.map(chat => [chat.id, chat]));
    const roots = chats.filter(
        chat => clear.has(chat.id) && (chat.parentChatId === undefined || !clear.has(chat.parentChatId))
    );
    const deleted = new Set<ChatId>();

    for (const root of roots) {
        deleted.add(root.id);

        for (const child of descendants(root.id)) deleted.add(child.id);
    }

    return {
        chats: roots,
        threads: roots.reduce((count, root) => count + descendants(root.id).length, 0),
        kept: chats.filter(chat => stale(chat) && !deleted.has(chat.id) && byId.has(chat.id)).length,
    };
}

/** The line under Old archived chats. One sentence when there is nothing to delete. */
export function oldArchiveSummary(plan: OldArchivedChats): string {
    if (plan.chats.length === 0) return 'No archived chats older than 30 days';

    const threads =
        plan.threads === 0
            ? ''
            : ` and ${plural(plan.threads, 'thread')} under ${plan.chats.length === 1 ? 'it' : 'them'}`;
    const verb = plan.chats.length + plan.threads === 1 ? 'is' : 'are';

    return `${plural(plan.chats.length, 'archived chat')}${threads} ${verb} older than 30 days. Folders and worktrees stay.`;
}

/** The confirmation for deleting `plan` from the space named `name`. */
export function oldArchiveConfirm(name: string, plan: OldArchivedChats): { title: string; message: string } {
    const threads =
        plan.threads === 0
            ? ''
            : ` ${plural(plan.threads, 'thread')} under ${plan.chats.length === 1 ? 'it' : 'them'} ${plan.threads === 1 ? 'goes' : 'go'} too.`;
    const kept =
        plan.kept === 0
            ? ''
            : ` ${plural(plan.kept, 'archived chat')} ${plan.kept === 1 ? 'stays' : 'stay'}, because a chat under ${plan.kept === 1 ? 'it' : 'them'} is newer or an agent is still working.`;

    return {
        title: `Delete ${plural(plan.chats.length, 'archived chat')}?`,
        message: `You can’t undo this.${threads}${kept} Tasks stay in ${name}. Folders and worktrees stay.`,
    };
}

/** The chat a run belongs to, walking up native sub-agents to the orchestrator that names one. */
function chatOfRun(run: RunLink, runs: Map<RunId, RunLink>): ChatId | undefined {
    const seen = new Set<RunId>();
    let current: RunLink | undefined = run;

    while (current && !seen.has(current.id)) {
        if (current.chatId) return current.chatId;

        seen.add(current.id);
        current = current.parentRunId ? runs.get(current.parentRunId) : undefined;
    }

    return undefined;
}
