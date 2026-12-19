import styles from './ActivityIndicator.module.css';
import { StatusDot } from './StatusDot';

/** At most two overlapping dots: attention takes precedence over an unread completion. */
export function ActivityIndicator({
    working,
    unread,
    attention,
    pulse = false,
}: {
    working: boolean;
    unread: boolean;
    attention: boolean;
    pulse?: boolean;
}) {
    const second = attention ? 'accent' : unread ? 'warning' : undefined;
    if (!working && !second) return null;
    const back = working && second ? (attention ? 'success' : 'warning') : undefined;
    const front = working && !attention ? 'success' : second;

    return (
        <span className={styles.indicator} aria-hidden>
            {back && (
                <StatusDot
                    tone={back}
                    status={pulse && back === 'success' ? 'running' : undefined}
                    className={styles.back}
                />
            )}
            <StatusDot
                tone={front}
                status={pulse && front === 'success' ? 'running' : undefined}
                className={back ? styles.front : styles.single}
            />
        </span>
    );
}
