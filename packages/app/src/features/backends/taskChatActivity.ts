import * as m from '@clowdy/i18n/messages';

import type { BackendTaskChatActivity } from '@clowdy/protocol';

/** One line of a shared task's Chats section. */
export interface TaskChatActivityRow {
    key: string;
    /** The chat's title, or `Private chat` for another member's private chat, whose title is never sent. */
    title: string;
    /** Who started the chat. */
    who: string;
    /** How far its work is, in a word or two. */
    status: string;
    /** The chat is private: its creator's alone. */
    private: boolean;
    /** The chat holds the task's claim: it is the one working on the task. */
    claim: boolean;
    /** The chat to open; absent when the member cannot read it. */
    chatId?: string;
    /** The member's own local chat on this computer or another enrolled machine. */
    localChatId?: string;
    /** True when `localChatId` lives on a non-local enrolled machine. */
    remote?: boolean;
    /** Machine hosting `localChatId` when known. */
    machineId?: string;
    /** Where the member's own local chat is, when it is not on this computer. */
    where?: string;
}

/** What the rows ask of this computer: the title of the member's own local chat, known only here, and the names of machines. */
export interface TaskChatActivityOptions {
    /** The local chat when `machineId` is this computer's machine on the backend and the chat exists in the selected project. */
    localChatOf?: (machineId: string, localChatId: string) => { title: string } | undefined;
    /** Resolves an own chat hosted on another enrolled machine. */
    remoteChatOf?: (machineId: string, localChatId: string) => { title?: string; canOpen: boolean } | undefined;
    machineName?: (machineId: string) => string | undefined;
}

/** Resolves the member's own local chats against this computer: only its own machine on the backend, only chats the project holds. */
export function localChatResolver(
    backendId: string,
    memberships: readonly { backendId: string; machineId: string }[],
    chats: ReadonlyMap<string, { title: string }>
): NonNullable<TaskChatActivityOptions['localChatOf']> {
    return (machineId, localChatId) => {
        const own = memberships.find(membership => membership.backendId === backendId);
        const chat = own?.machineId === machineId ? chats.get(localChatId) : undefined;
        return chat ? { title: chat.title } : undefined;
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

/**
 * The rows of a shared task's chats as this member sees them. A chat the member reads opens and shows its title; another member's
 * private chat shows only who works in it and how far, as the backend sent nothing more.
 */
export function taskChatActivityRows(
    activity: readonly BackendTaskChatActivity[],
    nameOf: (userId: string) => string,
    { localChatOf, remoteChatOf, machineName }: TaskChatActivityOptions = {}
): TaskChatActivityRow[] {
    return activity.map((item, index) =>
        item.readable
            ? {
                  key: item.chatId,
                  title: item.title,
                  who: nameOf(item.creatorUserId),
                  status: activityStatus(item),
                  private: item.visibility === 'private',
                  claim: item.claim,
                  chatId: item.chatId,
              }
            : item.localChat
              ? localRow(
                    item,
                    index,
                    nameOf,
                    localChatOf?.(item.localChat.machineId, item.localChat.localChatId),
                    remoteChatOf?.(item.localChat.machineId, item.localChat.localChatId),
                    machineName
                )
              : {
                    key: `private:${index}`,
                    title: m.desktop_connections_private_chat(),
                    who: nameOf(item.creatorUserId),
                    status: activityStatus(item),
                    private: true,
                    claim: item.claim,
                }
    );
}

/** The member's own local or enrolled machine chat: its title comes directly from its owning daemon. */
function localRow(
    item: Extract<BackendTaskChatActivity, { readable: false }>,
    index: number,
    nameOf: (userId: string) => string,
    own: { title: string } | undefined,
    remote: { title?: string; canOpen: boolean } | undefined,
    machineName: ((machineId: string) => string | undefined) | undefined
): TaskChatActivityRow {
    const { machineId, localChatId } = item.localChat!;
    const base = {
        key: `local:${machineId}:${localChatId || index}`,
        who: nameOf(item.creatorUserId),
        status: activityStatus(item),
        private: true,
        claim: item.claim,
    };
    if (own) return { ...base, title: own.title, localChatId, machineId };
    const name = machineName?.(machineId);
    const where = name ? m.desktop_connections_on_v0({ v0: name }) : m.desktop_connections_on_another_machine();
    if (remote) {
        return {
            ...base,
            title: remote.title ?? m.desktop_connections_local_chat(),
            ...(remote.canOpen && localChatId ? { localChatId, remote: true, machineId } : {}),
            where,
        };
    }
    return { ...base, title: m.desktop_connections_local_chat(), where };
}
