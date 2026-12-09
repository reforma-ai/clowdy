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
}

const RUN_STATUS: Record<string, string> = {
    queued: 'Queued',
    running: 'Working',
    waiting_background: 'Working',
    waiting_user: 'Waiting for an answer',
    blocked: 'Blocked',
    succeeded: 'Finished',
    failed: 'Failed',
    cancelled: 'Stopped',
    interrupted: 'Interrupted',
};

export function activityStatus(activity: Pick<BackendTaskChatActivity, 'state' | 'runStatus'>): string {
    if (activity.state === 'pending') return 'Starting';
    if (activity.state === 'failed') return "Couldn't start";
    if (activity.runStatus === null) return 'Not started';
    return RUN_STATUS[activity.runStatus] ?? 'Working';
}

/**
 * The rows of a shared task's chats as this member sees them. A chat the member reads opens and shows its title; another member's
 * private chat shows only who works in it and how far, as the backend sent nothing more.
 */
export function taskChatActivityRows(
    activity: readonly BackendTaskChatActivity[],
    nameOf: (userId: string) => string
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
            : {
                  key: `private:${index}`,
                  title: 'Private chat',
                  who: nameOf(item.creatorUserId),
                  status: activityStatus(item),
                  private: true,
                  claim: item.claim,
              }
    );
}
