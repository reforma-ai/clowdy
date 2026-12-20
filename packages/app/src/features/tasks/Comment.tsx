import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { More } from '@clowdy/icons/14';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { formatFullTime, formatMessageTime } from '../../shared/time';
import { AgentAvatar } from '../../stream/AgentAvatar';
import { Markdown } from '../../stream/Markdown';
import styles from './Comment.module.css';
import { CommentEditor } from './CommentEditor';

import type { TaskComment } from '@clowdy/protocol';

export interface CommentProps {
    comment: TaskComment;
    /** Who wrote it, as the line says it (`CommentsSection` decides what an agent is called and whether it is a link). */
    author: ReactNode;
    /** The comment is the person's own: only then it has Edit and Delete. An agent's is read only here, though the commands would take it. */
    isOwn: boolean;
    /** Saves the new body; resolves to whether the daemon took it. */
    onEdit: (body: string) => Promise<boolean>;
    /** Deletes the comment, after the person confirmed. */
    onDelete: () => Promise<void>;
}

/**
 * One comment: who wrote it, when, `edited` when its body was changed, and the Markdown. The person's own has Edit, which swaps the text for the editor
 * in place (the keyboard goes into it, and comes back to Edit when the edit ends), and Delete, which asks for a second press. The actions live in a menu reachable by pointer and keyboard.
 */
export function Comment({ comment, author, isOwn, onEdit, onDelete }: CommentProps) {
    const [isEditing, setIsEditing] = useState(false);
    const editButton = useRef<HTMLButtonElement>(null);
    const wasEditing = useRef(false);

    // The editor that held the keyboard is gone with the edit, and the page has it: it goes back to the button that opened the editor, unless the person has moved on.
    useEffect(() => {
        const isLost = !document.activeElement || document.activeElement === document.body;

        if (wasEditing.current && !isEditing && isLost) editButton.current?.focus();

        wasEditing.current = isEditing;
    }, [isEditing]);

    return (
        <article className={styles.comment} data-comment-id={comment.id}>
            <header className={styles.head}>
                <AgentAvatar role={comment.author.kind === 'user' ? 'executor' : 'orchestrator'} />
                <span className={styles.author}>{author}</span>
                <time
                    className={styles.time}
                    dateTime={new Date(comment.createdAt).toISOString()}
                    title={formatFullTime(comment.createdAt)}
                >
                    {formatMessageTime(comment.createdAt)}
                </time>
                {comment.editedAt !== undefined && (
                    <span
                        className={styles.time}
                        title={m.desktop_task_comment_edited_at({ time: formatFullTime(comment.editedAt) })}
                    >
                        {m.desktop_task_comment_edited()}
                    </span>
                )}

                {isOwn && !isEditing && (
                    <span className={styles.actions}>
                        <MenuTrigger>
                            <Button
                                ref={editButton}
                                iconOnly
                                size="xs"
                                variant="filling"
                                aria-label={m.desktop_workspace_comment_actions()}
                            >
                                <More />
                            </Button>
                            <Popover placement="bottom end" spacing="xs">
                                <Menu aria-label={m.desktop_workspace_comment_actions()}>
                                    <MenuItem id="edit" onAction={() => setIsEditing(true)}>
                                        {m.desktop_workspace_edit_comment()}
                                    </MenuItem>
                                    <MenuItem
                                        id="delete"
                                        isDanger
                                        onAction={() =>
                                            openConfirmModal({
                                                get title() {
                                                    return m.desktop_workspace_delete_comment_text();
                                                },
                                                get message() {
                                                    return m.desktop_workspace_this_comment_will_be_permanently_deleted_text();
                                                },
                                                get confirmLabel() {
                                                    return m.common_delete();
                                                },
                                                destructive: true,
                                                onConfirm: onDelete,
                                            })
                                        }
                                    >
                                        {m.desktop_task_comment_delete()}
                                    </MenuItem>
                                </Menu>
                            </Popover>
                        </MenuTrigger>
                    </span>
                )}
            </header>

            {isEditing ? (
                <CommentEditor
                    initial={comment.body}
                    aria-label={m.desktop_workspace_edit_comment()}
                    submitLabel={m.common_save()}
                    autoFocus
                    onCancel={() => setIsEditing(false)}
                    onSubmit={async body => {
                        // Nothing changed: the daemon would still mark the comment edited.
                        const isTaken = body === comment.body.trim() || (await onEdit(body));

                        if (isTaken) setIsEditing(false);

                        return isTaken;
                    }}
                />
            ) : (
                <Markdown text={comment.body} fromPerson={comment.author.kind === 'user'} />
            )}
        </article>
    );
}
