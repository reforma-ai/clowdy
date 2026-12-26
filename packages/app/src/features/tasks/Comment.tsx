import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { More, User } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { useEffect, useRef, useState } from 'react';

import { formatFullTime, formatMessageTime } from '../../shared/time';
import { Markdown } from '../../stream/Markdown';
import { AgentMark } from '../agents/AgentMark';
import styles from './Comment.module.css';
import { CommentEditor } from './CommentEditor';

import type { TaskComment } from '@clowdy/protocol';
import type { TimelineAuthor } from './taskTimeline';

/** Uniform squircle icon/avatar for both human members (`User`) and agent/provider chats (`AgentMark`, never `Layers`). */
export function AuthorAvatar({
    author,
    size = 'sm',
    className,
}: {
    author: TimelineAuthor;
    size?: 'sm' | 'xs';
    className?: string;
}) {
    const iconSize = size === 'xs' ? 12 : 14;

    return (
        <span aria-hidden className={cn(styles.avatar, className)} data-kind={author.kind} data-size={size}>
            {author.kind === 'user' ? (
                <User width={iconSize} height={iconSize} />
            ) : (
                <AgentMark engine={author.engine} size={iconSize} />
            )}
        </span>
    );
}

/** Clickable chat link when openable, or plain author name otherwise. */
export function AuthorName({ author, className }: { author: TimelineAuthor; className?: string }) {
    const label = author.title ?? author.name;

    if (author.onOpen) {
        return (
            <Button
                variant="inline"
                size="unset"
                className={cn(styles.authorLink, className)}
                onPress={author.onOpen}
                truncate
            >
                <span className={styles.authorLabel} title={label}>
                    {author.name}
                </span>
            </Button>
        );
    }

    return (
        <span className={cn(styles.authorText, className)} title={label}>
            {author.name}
        </span>
    );
}

export interface CommentProps {
    comment: TaskComment;
    /** Resolved uniform author identity (icon, name, optional open-chat action). */
    author: TimelineAuthor;
    /** The comment is the person's own: only then it has Edit and Delete. An agent's is read only here, though the commands would take it. */
    isOwn: boolean;
    /** Saves the new body; resolves to whether the daemon took it. */
    onEdit: (body: string) => Promise<boolean>;
    /** Deletes the comment, after the person confirmed. */
    onDelete: () => Promise<void>;
}

/**
 * One comment in the task timeline: uniform author header (squircle avatar/provider icon, clickable chat link or name,
 * timestamp, `edited` mark, actions menu) above a left-aligned speech-bubble card containing the Markdown body.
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
                <AuthorAvatar author={author} size="sm" />
                <span className={styles.author}>
                    <AuthorName author={author} />
                </span>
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

            <div className={styles.body}>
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
                    <div className={styles.bubble} data-comment-bubble>
                        <Markdown text={comment.body} fromPerson={comment.author.kind === 'user'} />
                    </div>
                )}
            </div>
        </article>
    );
}
