import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useRef, useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { useOptionalProjectState, useRootStore } from '../../stores';
import { editDraftKey, replyPrefix } from './composerDrafts';
import { beginEditSession, endEditSession } from './editSession';

import type { Attachment, Chat, Command, ProjectId } from '@clowdy/protocol';
import type { RootStore, RunStream } from '../../stores';

/** What lets go of a file uploaded for an edit that did not go through: nobody will send it, so the daemon need not keep it. */
const deleteUnsent = (root: RootStore, projectId: ProjectId, chatId: string) => (attachment: Attachment) =>
    void root
        .transportFor({ projectId, chatId })
        .deleteAttachment(projectId, attachment.id)
        .catch(() => undefined);

/** An edit that is open: the message, the key of its draft and files, and the edit on its way, which resolves to whether it went through. */
interface EditSession {
    itemId: string;
    key: string;
    sending?: Promise<boolean>;
}

/**
 * The sessions whose chat went with the shell it was in (the window became as narrow as a phone, or wide again), by chat. The other shell draws the same chat in the same
 * commit and takes its session over.
 */
const handedOver = new WeakMap<RootStore, Map<string, EditSession>>();

export interface EditMessageOptions {
    chat: Chat;
    /**
     * The chat's stream: the message to edit is one of its items, and the edit is over when it is not any more. Only that item is read, so a message
     * that streams does not draw the page again. A message that is not there is told to have gone only once the stream is loaded, rather than not to have come yet.
     */
    stream: RunStream | undefined;
    /** The chat can be written to: a chat that stops being so (its agent was signed out) closes the editor. */
    writable: boolean;
    /** The bytes of a file the message carries, for the previews in the editor. */
    attachmentBlob?: (attachment: Attachment) => Promise<Blob>;
}

/**
 * Editing a message of the person's in place, for a chat: one session at a time. `begin(itemId)` opens the editor on a message with `canEdit`, seeding
 * its own words and files (`editSession`, under `editDraftKey`, never the chat's draft); `submit` sends `chat.edit` and `cancel` ends the session with
 * nothing sent. A refusal is a toast with the daemon's words and the editor stays open with what is in it; a success closes it, and the cut itself comes
 * through the stream (`stream.truncated`). A message that goes while the editor is open (someone else's edit or fork cut it, a resync) closes it with a
 * toast, unless the edit being sent is what removed it. Leaving the chat ends the session, and with it what the editor uploaded and nobody sent, unless an
 * edit is on its way; a chat drawn again by the other shell keeps it (`handedOver`). There is no cancel while an edit is on its way: its files are being used.
 */
export function useEditMessage({ chat, stream, writable, attachmentBlob }: EditMessageOptions) {
    const root = useRootStore();
    const project = useOptionalProjectState();
    const projectId = chat.projectId;
    const [itemId, setItemId] = useState<string>();
    const [pending, setPending] = useState(false);
    // The open session. Read by what ends the session from outside the render, and by a second press made before the state has drawn.
    const open = useRef<EditSession | undefined>(undefined);

    /** Ends the session. `keepFiles` when the daemon has the files to use: the edit went through, or is on its way and would be refused one that was deleted. */
    const close = useCallback(
        (keepFiles = false) => {
            if (open.current === undefined) return;

            endEditSession(open.current.key, keepFiles ? undefined : deleteUnsent(root, projectId, chat.id));
            open.current = undefined;
            setItemId(undefined);
        },
        [root, projectId, chat.id]
    );

    // Leaving the chat takes the session with it, and nobody is left to send the files uploaded for it, unless an edit is on its way.
    useEffect(() => {
        const { compact } = root.ui;
        const sessions = handedOver.get(root) ?? new Map<string, EditSession>();
        const session = sessions.get(chat.id);

        handedOver.set(root, sessions);

        if (session) {
            sessions.delete(chat.id);
            open.current = session;
            setItemId(session.itemId);
            setPending(session.sending !== undefined);
            void session.sending?.then(ok => {
                if (open.current !== session) return;

                if (ok) close(true);
                setPending(false);
            });
        }

        return () => {
            const left = open.current;

            if (!left || root.ui.compact === compact) return close(left?.sending !== undefined);

            sessions.set(chat.id, left);
            open.current = undefined;
            // The other shell may not show this chat, and then it was left like any other.
            setTimeout(() => {
                if (sessions.get(chat.id) !== left) return;

                sessions.delete(chat.id);
                endEditSession(left.key, left.sending ? undefined : deleteUnsent(root, projectId, chat.id));
            });
        };
    }, [root, projectId, chat.id, close]);

    const present = itemId !== undefined && stream?.item(itemId)?.canEdit === true;
    const lost = itemId !== undefined && !pending && (!writable || (stream?.status === 'ready' && !present));

    useEffect(() => {
        if (!lost) return;

        if (writable) toast.warning({ message: m.desktop_the_message_is_no_longer_available() });

        close();
    }, [lost, writable, close]);

    // Stable while the chat and its stream stay, so the rows under the messages that hold it do not draw again.
    const begin = useCallback(
        (id: string) => {
            const item = stream?.item(id);

            if (open.current !== undefined || item?.body.kind !== 'user' || !item.canEdit) return;

            const key = editDraftKey(chat.id, id);

            beginEditSession(
                key,
                item.body,
                attachmentBlob,
                chat.engine ?? undefined,
                project?.chats ? chatId => project.chats.get(chatId) : undefined
            );
            open.current = { itemId: id, key };
            setItemId(id);
        },
        [stream, chat.id, chat.engine, attachmentBlob, project]
    );

    const cancel = useCallback(() => {
        if (!open.current?.sending) close();
    }, [close]);

    const submit = useCallback(
        async ({
            text,
            attachmentIds,
            quotes,
            handoffs,
            handoffDoc,
        }: {
            text: string;
            attachmentIds: string[];
            quotes?: Extract<Command, { type: 'chat.edit' }>['quotes'];
            handoffs?: Extract<Command, { type: 'chat.edit' }>['handoffs'];
            handoffDoc?: unknown;
        }) => {
            const session = open.current;

            if (itemId === undefined || !session || session.sending) return;

            const item = stream?.item(itemId);
            const originalReply = item?.body.kind === 'user' ? item.body.reply : undefined;
            const reply = originalReply && replyPrefix(text, originalReply.text) ? originalReply : undefined;

            let ok = false;
            let settle!: (ok: boolean) => void;

            session.sending = new Promise(resolve => {
                settle = resolve;
            });
            setPending(true);

            try {
                const result = await root.command({
                    type: 'chat.edit',
                    chatId: chat.id,
                    itemId,
                    text,
                    ...(reply && { reply }),
                    ...(quotes?.length && { quotes }),
                    ...(handoffs?.length && { handoffs, handoffDoc }),
                    ...(attachmentIds.length > 0 && { attachmentIds }),
                });

                ok = result.ok;

                if (result.ok) close(true);
                else toast.error({ message: displayError(result.error) || m.desktop_couldn_t_edit_the_message() });
            } finally {
                session.sending = undefined;
                settle(ok);
                setPending(false);
            }
        },
        [itemId, root, chat.id, close, stream]
    );

    return {
        /** The open session, while there is one: the message being edited and the key of its own draft and files. */
        session: itemId === undefined ? undefined : { itemId, draftKey: editDraftKey(chat.id, itemId) },
        /** `chat.edit` is on its way. */
        pending,
        begin,
        cancel,
        submit,
    };
}
