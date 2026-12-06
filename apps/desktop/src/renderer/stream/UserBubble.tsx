import { Attachments, PreviewableAttachment } from '@clowdy/components/Attachment';
import { Show } from '@clowdy/components/Show';
import { use, useEffect, useMemo, useState } from 'react';

import { replyPrefix } from '../features/chats/composerDrafts';
import { ReplyCard } from '../features/chats/ReplyCard';
import { isPicture } from '../shared/pictures';
import { Clamp } from './Clamp';
import { Markdown } from './Markdown';
import { MessageActions, type MessageActionsConfig } from './MessageActions';
import { AnnotationReferences, AttachmentReferences } from './markdown/AttachmentReferences';
import { personMarkdown } from './personMarkdown';
import { StreamLinksContext } from './StreamLinks';
import { SwipeHint } from './SwipeHint';
import styles from './UserBubble.module.css';
import { useAttachmentPreviews } from './useAttachmentPreviews';
import { useSwipeReply } from './useSwipeReply';

import type { Attachment, BrowserAnnotation, ReplyReference } from '@clowdy/protocol';

/** A message longer than this is clamped under a fade until the person opens it. */
const COLLAPSE_MIN_CHARS = 500;

/** The lines a long message shows until it is opened. */
const COLLAPSED_LINES = 16;

export interface UserBubbleProps {
    /** Animate a newly appended message once, not when returning to an existing one. */
    animateEntry?: boolean;
    text: string;
    reply?: ReplyReference;
    /** Files the message carries, shown above the text. */
    attachments?: readonly Attachment[];
    annotations?: readonly BrowserAnnotation[];
    /** When it was written, for the time of its row of actions. */
    at: number;
    /** Draws the row of actions under the message (the time it was written, and what it offers); without it the message has none. */
    actions?: MessageActionsConfig;
    /** The stream item this message is, so the turn rail can scroll to it. */
    turn?: string;
}

/**
 * What the person wrote: a tinted bubble on the right, with a row of actions and the time under it when it is given one. The text is Markdown, as the message box writes it; files, tasks and skills it mentions are chips.
 * The root is marked `data-message`: a selection is quoted by `SelectionReply` only when it lies inside one such element.
 */
export function UserBubble({
    text,
    reply,
    attachments,
    annotations,
    at,
    actions,
    turn,
    animateEntry = false,
}: UserBubbleProps) {
    const [entering, setEntering] = useState(animateEntry);
    useEffect(() => {
        if (animateEntry) setEntering(true);
    }, [animateEntry]);
    const { taskOfKey, skillOfName, attachmentBlob, annotationBlob, hasChat, onOpenMessage, agentNameOfChat } =
        use(StreamLinksContext);
    const pictures = useMemo(
        () =>
            (annotations ?? []).map((item, index) => ({
                id: item.screenshotId,
                name: 'Comment ' + (index + 1),
                mediaType: 'image/png',
            })),
        [annotations]
    );
    const previews = useAttachmentPreviews(attachments, annotations);
    const gallery = (attachments ?? []).flatMap(attachment => {
        const src = previews.get(attachment.id);
        return src && isPicture(attachment.mediaType) ? [{ src, alt: attachment.name }] : [];
    });
    const prefix = reply && replyPrefix(text, reply.text);
    const hasReply = Boolean(prefix);
    const message = hasReply && prefix ? text.slice(prefix.length).replace(/^\n\n/, '') : text;
    const body = (
        <AttachmentReferences value={attachments ?? []}>
            <AnnotationReferences value={annotations ?? []}>
                <Markdown text={personMarkdown(message, { taskOfKey, skillOfName })} fromPerson />
            </AnnotationReferences>
        </AttachmentReferences>
    );
    // A swipe is the Reply button's other way in: it needs the same handler and words.
    const swipes = Boolean(actions?.onReply && actions.swipeToReply && text.trim() !== '');
    const row = useSwipeReply<HTMLDivElement>({ enabled: swipes, onReply: () => actions?.onReply?.(text) });

    return (
        <div
            ref={row}
            className={styles.row}
            data-entering={entering || undefined}
            data-turn={turn}
            data-message=""
            data-message-id={turn}
        >
            {/* Before the row of actions, which stays the last child of the message (see `MessageActions`). */}
            <Show when={swipes}>
                <SwipeHint />
            </Show>
            <Show when={attachments?.length}>
                <Attachments size="sm" className={styles.files}>
                    {attachments?.map(attachment => (
                        <PreviewableAttachment
                            key={attachment.id}
                            gallery={gallery}
                            data={{
                                id: attachment.id,
                                filename: attachment.name,
                                mediaType: attachment.mediaType,
                                size: attachment.size,
                                preview: previews.get(attachment.id) ?? undefined,
                            }}
                            loading={Boolean(
                                attachmentBlob && isPicture(attachment.mediaType) && !previews.has(attachment.id)
                            )}
                        />
                    ))}
                </Attachments>
            </Show>
            {annotations?.map((annotation, index) => {
                const picture = pictures[index]!;
                return (
                    <div className={styles.bubble} key={annotation.id}>
                        <strong>Comment {index + 1}</strong>
                        <span className={styles.comment}>{annotation.comment}</span>
                        <Attachments size="sm">
                            <PreviewableAttachment
                                gallery={pictures.flatMap(file => {
                                    const src = previews.get(file.id);
                                    return src ? [{ src, alt: file.name }] : [];
                                })}
                                data={{
                                    id: picture.id,
                                    filename: picture.name,
                                    mediaType: picture.mediaType,
                                    preview: previews.get(picture.id) ?? undefined,
                                }}
                                loading={Boolean(annotationBlob && !previews.has(picture.id))}
                            />
                        </Attachments>
                        {previews.get(picture.id) === null && <span>Screenshot unavailable</span>}
                    </div>
                );
            })}
            <Show when={text.trim() !== ''}>
                <div className={styles.bubble}>
                    {hasReply && reply && (
                        <ReplyCard
                            message={reply}
                            who={reply.role === 'user' ? 'You' : (agentNameOfChat?.(reply.chatId) ?? 'Assistant')}
                            onOpen={
                                hasChat?.(reply.chatId) && onOpenMessage
                                    ? () => onOpenMessage(reply.chatId, reply.itemId)
                                    : undefined
                            }
                        />
                    )}
                    <Show when={message.length > COLLAPSE_MIN_CHARS} fallback={body}>
                        <Clamp lines={COLLAPSED_LINES} moreLabel="Show full message">
                            {body}
                        </Clamp>
                    </Show>
                </div>
            </Show>
            <Show when={actions}>{config => <MessageActions text={text} at={at} align="end" actions={config} />}</Show>
        </div>
    );
}
