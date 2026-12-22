import { Card } from '@clowdy/components/Card';
import * as m from '@clowdy/i18n/messages';
import { Completed, TaskPlaned, TaskPlaned2 } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { useRef } from 'react';
import { type AnimateOptions, Streamdown } from 'streamdown';

import { recapPreference } from '../features/chats/recapPreference';
import styles from './Markdown.module.css';
import { useCopyMessageSelection } from './markdown/ClipboardChip';
import { TableBreakoutContext } from './markdown/components/Table';
import { PERSON_REHYPE_PLUGINS, STREAMDOWN_OPTIONS } from './markdown/options';
import { separateOrderedLists } from './markdown/orderedListBreaks';
import { extractRecap, type RecapStatus, recapBlocks } from './markdown/recap';
import './markdown/markdown.css';

/** Fade each arriving chunk together without per-character delays that leave inline code pills blank. */
const STREAM_FADE = { animation: 'fadeIn', sep: 'word', duration: 150, stagger: 0 } as const satisfies AnimateOptions;

const RECAP_STATUS: Record<RecapStatus, { Icon: typeof Completed; label: string }> = {
    done: {
        Icon: Completed,
        get label() {
            return m.desktop_conversation_done();
        },
    },
    progress: {
        Icon: TaskPlaned,
        get label() {
            return m.desktop_conversation_in_progress();
        },
    },
    todo: {
        Icon: TaskPlaned2,
        get label() {
            return m.desktop_conversation_pending();
        },
    },
};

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
}

/** A message's text as Markdown, rendered into elements (never injected as HTML) by Streamdown, tuned for streaming. */
export function Markdown({
    text,
    streaming = false,
    fromPerson = false,
    allowRecap = false,
    breakoutTables = false,
}: MarkdownProps) {
    const content = useRef<HTMLDivElement>(null);
    useCopyMessageSelection(content);
    const recap = allowRecap && !fromPerson ? extractRecap(text, streaming) : undefined;

    return (
        <div ref={content} className={cn(styles.text, fromPerson && styles.person)}>
            {recap?.body !== '' && (
                <MarkdownText
                    text={recap?.body ?? text}
                    streaming={streaming && !recap}
                    fromPerson={fromPerson}
                    breakoutTables={breakoutTables}
                />
            )}
            {recap?.recap.trim() && recapPreference.enabled && <Recap text={recap.recap} streaming={recap.open} />}
        </div>
    );
}

function MarkdownText({ text, streaming, fromPerson = false, breakoutTables = false }: MarkdownProps) {
    return (
        <TableBreakoutContext value={breakoutTables}>
            <Streamdown
                {...STREAMDOWN_OPTIONS}
                // Streamdown's own utility classes get this prefix, so they never clash with the app's.
                prefix="streamdown"
                className="root"
                rehypePlugins={fromPerson ? PERSON_REHYPE_PLUGINS : STREAMDOWN_OPTIONS.rehypePlugins}
                disallowedElements={[]}
                mode={streaming ? 'streaming' : 'static'}
                animated={streaming ? STREAM_FADE : false}
                isAnimating={streaming}
            >
                {separateOrderedLists(text)}
            </Streamdown>
        </TableBreakoutContext>
    );
}

function Recap({ text, streaming }: { text: string; streaming: boolean }) {
    const blocks = recapBlocks(text, streaming);
    if (blocks.length === 0) return null;

    return (
        <Card variant="filled" paddingX="lg" paddingY="md" className={styles.recap} data-message-recap="">
            {blocks.map((block, index) => {
                const isLast = index === blocks.length - 1;
                if (block.type === 'steps') {
                    return (
                        <ul key={index} className={styles.steps}>
                            {block.steps.map(({ status, text }, stepIndex) => {
                                const { Icon, label } = RECAP_STATUS[status];
                                return (
                                    <li key={stepIndex} className={styles.step}>
                                        <Icon className={styles.statusIcon} aria-hidden />
                                        <span className={styles.statusLabel}>{label}</span>
                                        <MarkdownText
                                            text={text}
                                            streaming={streaming && isLast && stepIndex === block.steps.length - 1}
                                        />
                                    </li>
                                );
                            })}
                        </ul>
                    );
                }
                return <MarkdownText key={index} text={block.text} streaming={streaming && isLast} />;
            })}
        </Card>
    );
}
