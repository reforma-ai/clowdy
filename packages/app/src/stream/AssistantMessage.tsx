import { Show } from '@clowdy/components/Show';

import styles from './AssistantMessage.module.css';
import { Markdown } from './Markdown';
import { MessageActions, type MessageActionsConfig } from './MessageActions';
import { WidgetStreamingContext } from './markdown/widgetContext';
import { SwipeHint } from './SwipeHint';
import { useSwipeReply } from './useSwipeReply';

export interface AssistantMessageProps {
    /** The stream item, for restoring the reading position across chat switches. */
    itemId?: string;
    text: string;
    /** The text is still arriving. */
    streaming?: boolean;
    questionTitle?: string;
    /** When it was written, for the time of its row of actions. */
    at: number;
    /** Draws the row of actions under the message (the time it was written, and what it offers); without it the message has none. */
    actions?: MessageActionsConfig;
    /** Allows tables in the message body to expand beyond the reading column across the stream width. */
    breakoutTables?: boolean;
}

function displayText(text: string, streaming?: boolean): string {
    const trimmed = text.trim();
    if (
        streaming ||
        !((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))
    )
        return text;
    try {
        const formatted = JSON.stringify(JSON.parse(trimmed), null, 2);
        const longest = Math.max(2, ...Array.from(formatted.matchAll(/`+/g), match => match[0].length));
        const fence = '`'.repeat(longest + 1);
        return `${fence}json\n${formatted}\n${fence}`;
    } catch {
        return text;
    }
}

/**
 * What an agent wrote: its text, which is Markdown, across the width, with a row of actions under it when it is given one. The root is marked
 * `data-message`: a selection is quoted by `SelectionReply` only when it lies inside one such element.
 */
export function AssistantMessage({
    itemId,
    text,
    streaming,
    questionTitle,
    at,
    actions,
    breakoutTables = false,
}: AssistantMessageProps) {
    // A swipe is the Reply button's other way in: it needs the same handler and words.
    const swipes = Boolean(actions?.onReply && actions.swipeToReply && text.trim() !== '');
    const message = useSwipeReply<HTMLDivElement>({ enabled: swipes, onReply: () => actions?.onReply?.(text) });

    return (
        <div
            ref={message}
            className={styles.message}
            data-message=""
            data-message-id={itemId}
            data-scroll-anchor={itemId}
        >
            {/* Before the row of actions, which stays the last child of the message (see `MessageActions`). */}
            <Show when={swipes}>
                <SwipeHint />
            </Show>
            {questionTitle && <h4 className={styles.questionTitle}>{questionTitle}</h4>}
            {text && (
                <WidgetStreamingContext value={streaming ?? false}>
                    <Markdown
                        text={displayText(text, streaming)}
                        streaming={streaming}
                        allowRecap
                        runnableCommands
                        breakoutTables={breakoutTables}
                    />
                </WidgetStreamingContext>
            )}
            <Show when={actions}>
                {config => <MessageActions text={text} at={at} align="start" actions={config} />}
            </Show>
        </div>
    );
}
