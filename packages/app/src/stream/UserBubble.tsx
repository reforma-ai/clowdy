import { Attachments, PreviewableAttachment } from '@clowdy/components/Attachment';
import { docMentions } from '@clowdy/components/RichInput';
import { Show } from '@clowdy/components/Show';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { use, useEffect, useState } from 'react';

import { restoreAttachmentReferences } from '../features/chats/attachmentReferences';
import { quoteMention } from '../features/chats/codeQuote';
import { docOfMessage, replyPrefix } from '../features/chats/composerDrafts';
import { ReplyCard } from '../features/chats/ReplyCard';
import { isPicture } from '../shared/pictures';
import { Clamp } from './Clamp';
import { Markdown } from './Markdown';
import { MessageActions, type MessageActionsConfig } from './MessageActions';
import {
    AnnotationReference,
    AnnotationReferences,
    AttachmentReferences,
    MessageImagePreviews,
} from './markdown/AttachmentReferences';
import { ClipboardChip } from './markdown/ClipboardChip';
import { QuoteReferenceChip, QuoteReferences } from './markdown/QuoteReferenceChip';
import { personMarkdown } from './personMarkdown';
import { StreamLinksContext } from './StreamLinks';
import { SwipeHint } from './SwipeHint';
import styles from './UserBubble.module.css';
import { useAttachmentPreviews } from './useAttachmentPreviews';
import { useSwipeReply } from './useSwipeReply';

import type { Attachment, BrowserAnnotation, QuoteReference, ReplyReference } from '@clowdy/protocol';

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
    quotes?: readonly QuoteReference[];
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
    quotes,
    at,
    actions,
    turn,
    animateEntry = false,
}: UserBubbleProps) {
    const [entering, setEntering] = useState(animateEntry);
    useEffect(() => {
        if (animateEntry) setEntering(true);
    }, [animateEntry]);
    const {
        taskOfKey,
        skillOfName,
        chatOfId,
        attachmentBlob,
        hasChat,
        onOpenMessage,
        agentNameOfChat,
        authorOfMessage,
    } = use(StreamLinksContext);
    const author = turn ? authorOfMessage?.(turn) : undefined;
    const previews = useAttachmentPreviews(attachments, annotations);
    const gallery = (attachments ?? []).flatMap(attachment => {
        const src = previews.get(attachment.id);
        return src && isPicture(attachment.mediaType) ? [{ src, alt: attachment.name }] : [];
    });
    const prefix = reply && replyPrefix(text, reply.text);
    const hasReply = Boolean(prefix);
    const message = hasReply && prefix ? text.slice(prefix.length).replace(/^\n\n/, '') : text;
    const commentGallery = (annotations ?? []).flatMap((annotation, index) => {
        const src = previews.get(annotation.screenshotId);
        const alt = annotation.comment || `Comment ${index + 1}`;
        return src ? [{ src, alt }] : [];
    });
    // A removed inline chip does not remove the underlying comment or quote. Keep a chip for it in the same message.
    const linked = new Set(
        annotations?.length || quotes?.length
            ? docMentions(
                  restoreAttachmentReferences(docOfMessage(message), [], annotations ?? [], undefined, quotes ?? [])
              ).map(mention => mention.id)
            : []
    );
    const unreferenced = (annotations ?? []).flatMap((annotation, index) =>
        linked.has('annotation:' + annotation.id) ? [] : [{ annotation, index }]
    );
    const unreferencedQuotes = (quotes ?? []).filter(quote => !linked.has(`quote:${quote.id}`));
    const body = <Markdown text={personMarkdown(message, { taskOfKey, skillOfName, chatOfId })} fromPerson />;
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
            <Show when={text.trim() !== '' || !!annotations?.length || !!quotes?.length}>
                <MessageImagePreviews value={{ previews, attachments: gallery, annotations: commentGallery }}>
                    <AttachmentReferences value={attachments ?? []}>
                        <AnnotationReferences value={annotations ?? []}>
                            <QuoteReferences value={quotes ?? []}>
                                <div className={styles.bubble}>
                                    {hasReply && reply && (
                                        <ReplyCard
                                            message={reply}
                                            who={
                                                reply.role === 'user'
                                                    ? 'You'
                                                    : (agentNameOfChat?.(reply.chatId) ??
                                                      m.desktop_conversation_assistant())
                                            }
                                            onOpen={
                                                hasChat?.(reply.chatId) && onOpenMessage
                                                    ? () => onOpenMessage(reply.chatId, reply.itemId)
                                                    : undefined
                                            }
                                        />
                                    )}
                                    {(!!unreferenced.length || !!unreferencedQuotes.length) && (
                                        <div className={styles.commentReferences}>
                                            {unreferenced.map(({ annotation, index }) => (
                                                <AnnotationReference
                                                    key={annotation.id}
                                                    annotation={annotation}
                                                    index={index}
                                                />
                                            ))}
                                            {unreferencedQuotes.map(quote => (
                                                <ClipboardChip key={quote.id} mention={quoteMention(quote)}>
                                                    <QuoteReferenceChip quote={quote} />
                                                </ClipboardChip>
                                            ))}
                                        </div>
                                    )}
                                    <Show when={message.trim() !== ''}>
                                        <Show when={message.length > COLLAPSE_MIN_CHARS} fallback={body}>
                                            <Clamp lines={COLLAPSED_LINES} moreLabel="Show full message">
                                                {body}
                                            </Clamp>
                                        </Show>
                                    </Show>
                                </div>
                            </QuoteReferences>
                        </AnnotationReferences>
                    </AttachmentReferences>
                </MessageImagePreviews>
            </Show>
            {author && (
                <Text variant="sm" color="secondary">
                    {author}
                </Text>
            )}
            <Show when={actions}>{config => <MessageActions text={text} at={at} align="end" actions={config} />}</Show>
        </div>
    );
}
