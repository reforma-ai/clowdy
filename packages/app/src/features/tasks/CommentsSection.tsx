import { PanelLoadingState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { Observer } from 'mobx-react-lite';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useRunLabel } from '../../shared';
import { formatFullTime } from '../../shared/time';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { type StreamLinks, StreamLinksContext } from '../../stream/StreamLinks';
import { AuthorAvatar, AuthorName, Comment } from './Comment';
import { CommentEditor } from './CommentEditor';
import styles from './CommentsSection.module.css';
import { sendCommand } from './commands';
import { InlineRetry, None, Section } from './DetailSections';
import {
    buildTaskTimeline,
    eventActionText,
    resolveCommentAuthor,
    resolveEventAuthor,
    resolveRunAuthor,
    runActionText,
    type TimelineAuthor,
    type TimelineAuthorContext,
    timelineEntryCount,
} from './taskTimeline';
import { createdCommentId, formatAgo } from './taskView';
import { MAX_COMMENTS, useTaskComments } from './useTaskComments';
import { useTaskEvents } from './useTaskEvents';

import type { ChatId, Run, Task, TaskComment, TaskId } from '@clowdy/protocol';
import type { TaskChatActivityOptions } from '../backends/taskChatActivity';

export interface CommentsSectionProps {
    taskId: TaskId;
    /** The task being inspected; defaults to looking up `taskId` in the project store. */
    task?: Task;
    /** Assigned local runs for run lifecycle entries in the timeline. */
    taskRuns?: readonly Run[];
    /** Opens an agent's chat directly (preferred over `onOpenRun` when the run belongs to a chat). */
    onOpenChat?: (chatId: ChatId) => void;
    /** Opens the run an agent's comment or event names in Agents when no chat exists. */
    onOpenRun: (runId: string) => void;
    /** Opens a task a comment names by its key. */
    onOpenTask: (taskId: TaskId) => void;
    /** Shared-Space resolvers for own local and enrolled remote agent chats. */
    localChatOf?: TaskChatActivityOptions['localChatOf'];
    remoteChatOf?: TaskChatActivityOptions['remoteChatOf'];
    onOpenLocal?: (localChatId: string) => void;
    onOpenRemote?: (machineId: string, chatId: string) => void;
    /** The task is archived: its timeline is read only, with no composer and no Edit or Delete on comments. */
    isReadOnly?: boolean;
}

/** A minute-resolution clock for relative timestamps on compact timeline rows. */
function useNow(): number {
    const [now, setNow] = useState(Date.now);

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000);

        return () => clearInterval(timer);
    }, []);

    return now;
}

function TimelineEventRow({
    id,
    author,
    action,
    detail,
    at,
    now,
}: {
    id: string;
    author: TimelineAuthor;
    action: string;
    detail?: string;
    at: number;
    now: number;
}) {
    const summary = detail ? `${author.name} ${action}\n${detail}` : `${author.name} ${action}`;

    return (
        <div className={styles.eventRow} data-timeline-event={id} title={summary}>
            <span className={styles.eventIconSlot}>
                <AuthorAvatar author={author} size="xs" />
            </span>
            <span className={styles.eventContent}>
                <span className={styles.eventAuthor}>
                    <AuthorName author={author} />
                </span>
                <span className={styles.eventAction}>
                    {action}
                    {detail && <span className={styles.eventDetail}>{` ${detail}`}</span>}
                </span>
            </span>
            <time className={styles.eventTime} dateTime={new Date(at).toISOString()} title={formatFullTime(at)}>
                {formatAgo(at, now)}
            </time>
        </div>
    );
}

/**
 * Unified GitHub-style oldest-first task timeline combining durable task events, local run lifecycle logs,
 * and left-aligned comment bubble cards, with the comment composer anchored at the bottom.
 */
export function CommentsSection({
    taskId,
    task: taskProp,
    taskRuns = [],
    onOpenChat,
    onOpenRun,
    onOpenTask,
    localChatOf,
    remoteChatOf,
    onOpenLocal,
    onOpenRemote,
    isReadOnly = false,
}: CommentsSectionProps) {
    const root = useRootStore();
    const project = useProjectState();
    const labelOf = useRunLabel();
    const ui = useProjectUi();
    const { state, retry } = useTaskComments(taskId);
    const { events, error: eventsError, retry: retryEvents } = useTaskEvents(taskId);
    const now = useNow();
    const composer = useRef<HTMLDivElement>(null);
    // The comment the person has just sent, which the composer is brought into view for once it is in the list, and the one it was done for.
    const [sentId, setSentId] = useState<string>();
    const broughtIntoView = useRef<string>(undefined);
    // A key in a comment is a chip that opens the task, as in a chat, an archived one the window knows too.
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
        <Observer>
            {() => {
                const task = taskProp ?? project.taskById(taskId);
                const comments = state.status === 'ready' ? state.comments : [];
                const entries = buildTaskTimeline({ task, events, taskRuns, comments });

                const authorCtx: TimelineAuthorContext = {
                    chats: project.chats,
                    runs: project.runs,
                    labelOf,
                    source: project.source,
                    taskCreator: project.backendExtras.get(taskId)?.createdBy,
                    onOpenChat,
                    onOpenRun,
                    localChatOf,
                    remoteChatOf,
                    onOpenLocal,
                    onOpenRemote,
                };

                const count =
                    state.status === 'ready' ? timelineEntryCount(entries, state.total, state.isCut) : undefined;

                return (
                    <Section title={m.desktop_workspace_activity()} count={count}>
                        {entries.length > 0 && (
                            <StreamLinksContext value={links}>
                                <div className={styles.timeline} data-task-timeline>
                                    {entries.map(entry => {
                                        if (entry.type === 'event') {
                                            return (
                                                <TimelineEventRow
                                                    key={entry.id}
                                                    id={entry.id}
                                                    author={resolveEventAuthor(entry.event, entry.synthetic, authorCtx)}
                                                    action={eventActionText(entry.event)}
                                                    at={entry.at}
                                                    now={now}
                                                />
                                            );
                                        }

                                        if (entry.type === 'run') {
                                            return (
                                                <TimelineEventRow
                                                    key={entry.id}
                                                    id={entry.id}
                                                    author={resolveRunAuthor(entry.run, authorCtx)}
                                                    action={runActionText(entry.phase)}
                                                    detail={entry.detail}
                                                    at={entry.at}
                                                    now={now}
                                                />
                                            );
                                        }

                                        const { comment } = entry;

                                        return (
                                            <div key={comment.id} className={styles.commentItem}>
                                                <Comment
                                                    comment={comment}
                                                    author={resolveCommentAuthor(comment, authorCtx)}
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
                                            </div>
                                        );
                                    })}
                                </div>
                            </StreamLinksContext>
                        )}

                        {state.status === 'loading' && (
                            <PanelLoadingState label={m.desktop_workspace_loading_comments()} />
                        )}

                        {state.status === 'failed' && (
                            <InlineRetry message={m.desktop_task_comments_failed()} onRetry={retry} />
                        )}

                        {state.status === 'ready' && entries.length === 0 && (
                            <None>{m.desktop_workspace_no_comments_yet()}</None>
                        )}

                        {state.status === 'ready' && state.isCut && (
                            <None>{m.desktop_first_comments({ count: MAX_COMMENTS })}</None>
                        )}

                        {state.status === 'ready' && state.refreshError !== undefined && (
                            <InlineRetry
                                message={m.desktop_task_comments_refresh_failed()}
                                onRetry={retry}
                                role="alert"
                            />
                        )}

                        {eventsError !== undefined && (
                            <InlineRetry message={m.desktop_task_events_failed()} onRetry={retryEvents} role="alert" />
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
            }}
        </Observer>
    );
}
