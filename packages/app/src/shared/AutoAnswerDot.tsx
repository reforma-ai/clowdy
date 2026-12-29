import { Tooltip, type TooltipProps } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';

import styles from './AutoAnswerDot.module.css';
import { StatusDot } from './StatusDot';
import { useNow } from './useNow';

import type { AutoAnswerCountdown } from '@clowdy/protocol';
import type { CSSProperties } from 'react';

/** The dot of a question that will answer itself, in a ring that empties as its time runs out. The label and the tooltip say the time left. */
export function AutoAnswerDot({
    autoAnswer,
    label,
    placement,
    className,
}: {
    autoAnswer: AutoAnswerCountdown;
    label: string;
    placement?: TooltipProps['placement'];
    className?: string;
}) {
    const left = useAutoAnswerRemaining(autoAnswer.at);
    const timeLeft = autoAnswerCountdown(left);

    return (
        <Tooltip
            content={
                <span className={styles.tooltip}>
                    <span>{label}</span>
                    <span className={styles.timeLeft}>{timeLeft}</span>
                </span>
            }
            placement={placement}
        >
            <span className={className} role="img" aria-label={`${label}, ${timeLeft}`} tabIndex={-1}>
                <AutoAnswerMark autoAnswer={autoAnswer} remainingMs={left} />
            </span>
        </Tooltip>
    );
}

export function useAutoAnswerRemaining(at: number): number {
    // The ring is small, so a step every few seconds looks continuous. The last minute is told in seconds.
    return Math.max(0, at - useNow(at - Date.now() > 65_000 ? 5000 : 1000));
}

export function AutoAnswerMark({
    autoAnswer: { from, at },
    remainingMs,
}: {
    autoAnswer: AutoAnswerCountdown;
    remainingMs: number;
}) {
    if (remainingMs <= 0 || at <= from) return <StatusDot tone="accent" />;
    const share = Math.min(1, remainingMs / (at - from));
    return (
        <span
            aria-hidden
            className={styles.ring}
            style={{ '--auto-answer-left': `${Math.round(share * 1000) / 10}%` } as CSSProperties}
        >
            <span className={styles.center} />
        </span>
    );
}

export function autoAnswerCountdown(remainingMs: number): string {
    const seconds = Math.max(0, Math.ceil(remainingMs / 1000));

    return seconds > 60
        ? m.desktop_question_auto_answer_in_minutes({ count: Math.ceil(seconds / 60) })
        : m.desktop_question_auto_answer_in_seconds({ count: seconds });
}
