import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';

import styles from './DiffStat.module.css';

export interface DiffStatProps {
    added: number;
    removed: number;
    className?: string;
    inheritFont?: boolean;
}

/** The size of a change as `+N −M`, in code type by default, with success and danger colours. */
export function DiffStat({ added, removed, className, inheritFont }: DiffStatProps) {
    return (
        <span className={cn(styles.diffStat, className)} data-inherit-font={inheritFont || undefined}>
            {added > 0 && <span className={styles.added}>{`+${added}`}</span>}
            {removed > 0 && <span className={styles.removed}>{`−${removed}`}</span>}
        </span>
    );
}

DiffStat.displayName = 'DiffStat';

/** Five squares summarise a file's magnitude and composition. Add data-diff-row to the containing row. */
export const FileDiffStat = observer(function FileDiffStat({
    added,
    removed,
    className,
    inheritFont,
    id,
}: DiffStatProps & { id?: string }) {
    const total = added + removed;
    const filled =
        total === 0
            ? 0
            : Math.max(
                  added > 0 && removed > 0 ? 2 : 1,
                  total <= 5 ? 1 : total <= 20 ? 2 : total <= 50 ? 3 : total <= 100 ? 4 : 5
              );
    const green =
        added === 0
            ? 0
            : removed === 0
              ? filled
              : Math.max(1, Math.min(filled - 1, Math.round((filled * added) / total)));
    return (
        <span
            data-file-diff-stat
            id={id}
            className={cn(styles.indicator, className)}
            aria-label={fileDiffStatLabel(added, removed)}
            role="img"
        >
            <span className={styles.squares} aria-hidden="true">
                {Array.from({ length: 5 }, (_, i) => (
                    <span
                        key={i}
                        className={
                            i < green ? styles.squareAdded : i < filled ? styles.squareRemoved : styles.squareEmpty
                        }
                    />
                ))}
            </span>
            <span className={styles.reveal} data-inherit-font={inheritFont || undefined} aria-hidden="true">
                {total ? <DiffStat added={added} removed={removed} inheritFont /> : m.common_no_line_changes()}
            </span>
        </span>
    );
});

/** Spoken count, including an explicit zero-change state. */
export function fileDiffStatLabel(added: number, removed: number): string {
    if (added > 0 && removed > 0) return m.common_diff_both({ added, removed });
    if (added > 0) return m.common_diff_added({ count: added });
    if (removed > 0) return m.common_diff_removed({ count: removed });
    return m.common_no_line_changes();
}
