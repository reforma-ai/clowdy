import { Button } from '@clowdy/components/Button';
import { Show } from '@clowdy/components/Show';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from 'react';

import styles from './Clamp.module.css';

export interface ClampProps {
    children: ReactNode;
    /** How many lines show until the person opens the rest. */
    lines: number;
    /** The toggle's words while the text is clamped (`Show full message`); open, it says `Show less`. */
    moreLabel: string | ((hiddenLines: number) => string);
    /** Where the toggle sits: under the end of a bubble, under the start of a text, or centred across the foot of a card, pressed anywhere along its width. */
    align?: 'start' | 'end' | 'full';
}

/** Clamps a long text to a few lines under a fade. The toggle shows only when the clamp hides something. */
export function Clamp({ children, lines, moreLabel, align = 'end' }: ClampProps) {
    const content = useRef<HTMLDivElement>(null);
    const [expanded, setExpanded] = useState(false);
    const [clipped, setClipped] = useState(false);
    const [hiddenLines, setHiddenLines] = useState(0);

    useLayoutEffect(() => {
        const inner = content.current;
        const clamp = inner?.parentElement;

        if (!inner || !clamp || expanded) return;

        const measure = () => {
            setClipped(clamp.scrollHeight > clamp.clientHeight + 1);
            setHiddenLines(Math.round((clamp.scrollHeight - clamp.clientHeight) / (clamp.clientHeight / lines)) || 1);
        };
        const observer = new ResizeObserver(measure);

        measure();
        observer.observe(inner);

        return () => observer.disconnect();
    }, [expanded, lines]);

    return (
        <>
            <div
                className={styles.clamp}
                data-expanded={expanded}
                data-clipped={clipped}
                style={{ '--clamp-lines': lines } as CSSProperties}
            >
                <div ref={content}>{children}</div>
            </div>
            <Show when={clipped}>
                <Button
                    variant="inline"
                    color="secondary"
                    className={styles.toggle}
                    data-align={align}
                    aria-expanded={expanded}
                    onPress={() => setExpanded(!expanded)}
                >
                    {expanded
                        ? m.desktop_conversation_show_less()
                        : typeof moreLabel === 'string'
                          ? moreLabel
                          : moreLabel(hiddenLines)}
                    <ChevronDown className="chevron" aria-expanded={expanded} aria-hidden />
                </Button>
            </Show>
        </>
    );
}
