import { Card } from '@clowdy/components/Card';
import { cn } from '@clowdy/lib';
import { useContext, useMemo, useRef } from 'react';
import { type AnimateOptions, Streamdown } from 'streamdown';

import { recapPreference } from '../features/chats/recapPreference';
import styles from './Markdown.module.css';
import { useCopyMessageSelection } from './markdown/ClipboardChip';
import { unclosedFence } from './markdown/codeCitation';
import { TableBreakoutContext } from './markdown/components/Table';
import { PERSON_REHYPE_PLUGINS, STREAMDOWN_OPTIONS } from './markdown/options';
import { separateOrderedLists } from './markdown/orderedListBreaks';
import { RunnableCommandsContext } from './markdown/RunCommandButton';
import { extractRecap } from './markdown/recap';
import { WIDGET_FENCE, WidgetStreamingContext } from './markdown/widgetContext';
import { useStreamingContainment } from './useStreamingContainment';
import './markdown/markdown.css';

/** Fade each arriving chunk together without per-character delays that leave inline code pills blank. */
const STREAM_FADE = { animation: 'fadeIn', sep: 'word', duration: 150, stagger: 0 } as const satisfies AnimateOptions;

export interface MarkdownProps {
    text: string;
    /** The text is still arriving: Markdown not yet closed is drawn as if it were, a caret follows, new text fades in. */
    streaming?: boolean;
    /** What a person typed, not an agent: no raw HTML, single line breaks kept. */
    fromPerson?: boolean;
    /** Agent messages and reports can end in a recap. */
    allowRecap?: boolean;
    /** Allow top-level tables to break out beyond the surrounding reading column width. */
    breakoutTables?: boolean;
    /** The chat's agent wrote it: a command it marked as runnable gets a button that runs it in the terminal. */
    runnableCommands?: boolean;
}

/** A message's text as Markdown, rendered into elements (never injected as HTML) by Streamdown, tuned for streaming. */
export function Markdown({
    text,
    streaming = false,
    fromPerson = false,
    allowRecap = false,
    breakoutTables = false,
    runnableCommands = false,
}: MarkdownProps) {
    const content = useRef<HTMLDivElement>(null);
    useCopyMessageSelection(content);
    useStreamingContainment(content, streaming && !fromPerson);
    const runnable = useMemo(
        () => (runnableCommands && !fromPerson ? { allowed: true, unclosed: unclosedFence(text) } : { allowed: false }),
        [text, runnableCommands, fromPerson]
    );
    const recap = allowRecap && !fromPerson ? extractRecap(text, streaming) : undefined;
    const showRecap = Boolean(recap?.recap.trim() && recapPreference.enabled);
    const bodyText = recap ? (showRecap ? recap.body : [recap.body, recap.after].filter(Boolean).join('\n\n')) : text;

    return (
        <RunnableCommandsContext value={runnable}>
            <div ref={content} className={cn(styles.text, fromPerson && styles.person)}>
                {bodyText !== '' && (
                    <MarkdownText
                        text={bodyText}
                        streaming={streaming && (!recap || (!showRecap && !recap.open))}
                        fromPerson={fromPerson}
                        breakoutTables={breakoutTables}
                    />
                )}
                {showRecap && recap && (
                    <Card variant="filled" paddingX="lg" paddingY="md" className={styles.recap} data-message-recap="">
                        <MarkdownText text={recap.recap} streaming={recap.open} />
                    </Card>
                )}
                {showRecap && recap?.after && (
                    <MarkdownText
                        text={recap.after}
                        streaming={streaming && !recap.open}
                        fromPerson={fromPerson}
                        breakoutTables={breakoutTables}
                    />
                )}
            </div>
        </RunnableCommandsContext>
    );
}

function MarkdownText({ text, streaming, fromPerson = false, breakoutTables = false }: MarkdownProps) {
    const widgetStreaming = useContext(WidgetStreamingContext);
    const canRenderWidgets = !fromPerson && widgetStreaming !== null;
    // Streamdown uses a different React tree in static mode. Keep a widget mounted, with its local selection, as the answer ends.
    const keepBlocksMounted = canRenderWidgets && WIDGET_FENCE.test(text);
    const content = (
        <TableBreakoutContext value={breakoutTables}>
            <Streamdown
                {...STREAMDOWN_OPTIONS}
                // Streamdown's own utility classes get this prefix, so they never clash with the app's.
                prefix="streamdown"
                className="root"
                rehypePlugins={fromPerson ? PERSON_REHYPE_PLUGINS : STREAMDOWN_OPTIONS.rehypePlugins}
                disallowedElements={[]}
                mode={streaming || keepBlocksMounted ? 'streaming' : 'static'}
                parseIncompleteMarkdown={streaming}
                animated={streaming ? STREAM_FADE : false}
                isAnimating={streaming}
            >
                {separateOrderedLists(text)}
            </Streamdown>
        </TableBreakoutContext>
    );

    // Person-authored Markdown never opens live widgets or HTML previews, even inside a parent that allows them for agent text.
    return fromPerson ? <WidgetStreamingContext value={null}>{content}</WidgetStreamingContext> : content;
}
