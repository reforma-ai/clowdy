import * as m from '@clowdy/i18n/messages';

import type { BackendTaskChatActivity, Chat } from '@clowdy/protocol';

type ChatIdentity = Pick<Chat, 'title' | 'engine'>;

/** One line of a shared task's Chats section. */
export interface TaskChatActivityRow {
    key: string;
    title: string;
    engine?: Chat['engine'];
    /** Who started the chat. */
    who: string;
    /** How far its work is, in a word or two. */
    status: string;
    /** The chat holds the task's claim: it is the one working on the task. */
    claim: boolean;
    /** The member's own local chat on this computer or another enrolled machine. */
    localChatId?: string;
    /** True when `localChatId` lives on a non-local enrolled machine. */
    remote?: boolean;
    /** Machine hosting `localChatId` when known. */
    machineId?: string;
}

/** The chat metadata available from devices this member can access. */
export interface TaskChatActivityOptions {
    /** The local chat when `machineId` is this computer's machine on the backend and the chat exists in the selected project. */
    localChatOf?: (machineId: string, localChatId: string) => ChatIdentity | undefined;
    /** Resolves an own chat hosted on another enrolled machine. */
    remoteChatOf?: (
        machineId: string,
        localChatId: string
    ) => (Partial<ChatIdentity> & { canOpen: boolean }) | undefined;
}

/** Resolves the member's own local chats against this computer: only its own machine on the backend, only chats the project holds. */
export function localChatResolver(
    backendId: string,
    memberships: readonly { backendId: string; machineId: string }[],
    chats: ReadonlyMap<string, ChatIdentity>
): NonNullable<TaskChatActivityOptions['localChatOf']> {
    return (machineId, localChatId) => {
        const own = memberships.find(membership => membership.backendId === backendId);
        return own?.machineId === machineId ? chats.get(localChatId) : undefined;
    };
}

const RUN_STATUS: Record<string, string> = {
    get queued() {
        return m.desktop_status_queued();
    },
    get running() {
        return m.desktop_status_working();
    },
    get waiting_background() {
        return m.desktop_status_working();
    },
    get waiting_user() {
        return m.desktop_conversation_waiting_for_an_answer();
    },
    blocked: 'Blocked',
    get succeeded() {
        return m.desktop_workspace_finished();
    },
    get failed() {
        return m.desktop_status_failed();
    },
    get cancelled() {
        return m.desktop_connections_stopped();
    },
    get interrupted() {
        return m.desktop_status_interrupted();
    },
};

export function activityStatus(activity: Pick<BackendTaskChatActivity, 'state' | 'runStatus'>): string {
    if (activity.state === 'pending') return m.desktop_workspace_starting();
    if (activity.state === 'failed') return m.desktop_connections_couldn_t_start();
    if (activity.runStatus === null) return m.desktop_connections_not_started();
    return RUN_STATUS[activity.runStatus] ?? m.desktop_status_working();
}

export function taskChatActivityRows(
    activity: readonly BackendTaskChatActivity[],
    nameOf: (userId: string) => string,
    { localChatOf, remoteChatOf }: TaskChatActivityOptions = {}
): TaskChatActivityRow[] {
    return activity.map((item, index) => {
        const summary = { who: nameOf(item.creatorUserId), status: activityStatus(item), claim: item.claim };
        if (item.readable) return { ...summary, key: item.chatId, title: item.title };
        if (!item.localChat) {
            return { ...summary, key: `unavailable:${index}`, title: m.desktop_workspace_chat_unavailable() };
        }

        const { machineId, localChatId } = item.localChat;
        const base = { ...summary, key: `local:${machineId}:${localChatId || index}` };
        const own = localChatOf?.(machineId, localChatId);
        if (own) return { ...base, title: own.title, engine: own.engine, localChatId };

        const remote = remoteChatOf?.(machineId, localChatId);
        const canOpen = remote?.canOpen && Boolean(localChatId);
        return {
            ...base,
            title: remote?.title ?? (canOpen ? m.desktop_conversation_chat() : m.desktop_workspace_chat_unavailable()),
            engine: remote?.engine,
            ...(canOpen && { localChatId, remote: true, machineId }),
        };
    });
}
