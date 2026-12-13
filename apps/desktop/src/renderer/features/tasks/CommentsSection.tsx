import { PanelLoadingState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { useLayoutEffect, useRef, useState } from 'react';

import { useRunLabel } from '../../shared';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { type StreamLinks, StreamLinksContext } from '../../stream/StreamLinks';
import { Comment } from './Comment';
import { CommentEditor } from './CommentEditor';
import styles from './CommentsSection.module.css';
import { sendCommand } from './commands';
import { InlineRetry, None, Section } from './DetailSections';
import { createdCommentId } from './taskView';
import { MAX_COMMENTS, useTaskComments } from './useTaskComments';

import type { Actor, TaskComment, TaskId } from '@clowdy/protocol';

export interface CommentsSectionProps {
    taskId: TaskId;
    /** Opens the run an agent's comment names, in Agents. */
    onOpenRun: (runId: string) => void;
    /** Opens a task a comment names by its key. */
    onOpenTask: (taskId: TaskId) => void;
    /** The task is archived: its comments are read and nothing more, with no composer and no Edit or Delete on the person's own. */
    isReadOnly?: boolean;
}

/**
 * The task's comments, oldest first, with a composer under them. They are read when the panel opens and again when anyone changes them (`useTaskComments`);
 * a read that fails leaves the comments on show and says so under them, with Retry. The list does not move when a comment arrives, since it grows at its end;
 * the person's own comment brings the composer back into view once it is in the list, and nothing else scrolls. The person edits and deletes their own comments,
 * and an agent's are read only; those of an archived task are all read only. What the person has typed in the composer and not sent is kept for the task
 * (`ProjectUi.commentDraft`), so it is there when the task's panel opens again.
 */
export function CommentsSection({ taskId, onOpenRun, onOpenTask, isReadOnly = false }: CommentsSectionProps) {
    const root = useRootStore();
    const project = useProjectState();
    const labelOf = useRunLabel();
    const ui = useProjectUi();
    const { state, retry } = useTaskComments(taskId);
    const composer = useRef<HTMLDivElement>(null);
    // The comment the person has just sent, which the composer is brought into view for once it is in the list, and the one it was done for.
    const [sentId, setSentId] = useState<string>();
    const broughtIntoView = useRef<string>(undefined);
    // A key in a comment is a chip that opens the task, as in a chat, an archived one the window knows too. One object for the section's life, which reads the latest project and handler when asked.
    const latest = useRef({ project, onOpenTask });
    const [links] = useState<StreamLinks>(() => ({
        taskOfKey: key => latest.current.project.taskOfKey(key),
        onOpenTask: id => latest.current.onOpenTask(id),
    }));

    useLayoutEffect(() => {
        latest.current = { project, onOpenTask };
    });

    // The daemon's reply and the list that holds the comment come in either order, so the effect looks again when either arrives.
    useLayoutEffect(() => {
        if (
            sentId !== undefined &&
            sentId !== broughtIntoView.current &&
            state.status === 'ready' &&
            state.comments.some(comment => comment.id === sentId)
        ) {
            broughtIntoView.current = sentId;
            composer.current?.scrollIntoView({ block: 'nearest' });
        }
    }, [state, sentId]);

    const authorOf = (author: Actor, commentId: string) => {
        // A Space of a backend knows who wrote a comment: a member by name, the connection's own member as You, an agent with its machine.
        if (project.source) return project.source.authorLabel(commentId);

        if (author.kind === 'user') return m.desktop_conversation_you();

        if (author.kind === 'provider') return author.provider;

        const run = project.runs.get(author.runId);

        // The run may have been deleted since: the comment stays, and the name is only "Agent".
        return run ? (
            <button type="button" className={styles.agent} title={labelOf(run)} onClick={() => onOpenRun(run.id)}>
                {labelOf(run)}
            </button>
        ) : (
            'Agent'
        );
    };

    const send = async (body: string) => {
        const result = await sendCommand(root, { type: 'task.comment.add', taskId, body }, project);

        if (result.ok) setSentId(createdCommentId(result.data));

        return result.ok;
    };

    const edit = async (comment: TaskComment, body: string) =>
        (await sendCommand(root, { type: 'task.comment.edit', taskId, commentId: comment.id, body }, project)).ok;

    const remove = async (comment: TaskComment) =>
        void (await sendCommand(root, { type: 'task.comment.delete', taskId, commentId: comment.id }, project));

    return (
        <Section title={m.desktop_workspace_comments()} count={state.status === 'ready' ? state.total : undefined}>
            {state.status === 'loading' && <PanelLoadingState label={m.desktop_workspace_loading_comments()} />}

            {state.status === 'failed' && <InlineRetry message={m.desktop_task_comments_failed()} onRetry={retry} />}

            {state.status === 'ready' && state.comments.length === 0 && (
                <None>{m.desktop_workspace_no_comments_yet()}</None>
            )}

            {state.status === 'ready' && state.comments.length > 0 && (
                <StreamLinksContext value={links}>
                    <div className={styles.list}>
                        {state.comments.map(comment => (
                            <Comment
                                key={comment.id}
                                comment={comment}
                                author={authorOf(comment.author, comment.id)}
                                isOwn={
                                    !isReadOnly &&
                                    (project.source
                                        ? project.source.supports('commentEdit') &&
                                          project.source.isOwnComment(comment.id)
                                        : comment.author.kind === 'user')
                                }
                                onEdit={body => edit(comment, body)}
                                onDelete={() => remove(comment)}
                            />
                        ))}
                    </div>
                </StreamLinksContext>
            )}

            {state.status === 'ready' && state.isCut && (
                <None>{m.desktop_first_comments({ count: MAX_COMMENTS })}</None>
            )}

            {state.status === 'ready' && state.refreshError !== undefined && (
                <InlineRetry message={m.desktop_task_comments_refresh_failed()} onRetry={retry} role="alert" />
            )}

            {!isReadOnly && (
                <div ref={composer}>
                    <CommentEditor
                        key={taskId}
                        aria-label={m.desktop_workspace_write_a_comment()}
                        submitLabel="Send"
                        draft={ui.commentDraft(taskId)}
                        onDraftChange={text => ui.setCommentDraft(taskId, text)}
                        onSubmit={send}
                    />
                </div>
            )}
        </Section>
    );
}
