import { ArrowDown, ArrowUp } from '@clowdy/icons/8';

import styles from './CommitCountBadge.module.css';

export function CommitCountBadge({ ahead = 0, behind = 0 }: { ahead?: number; behind?: number }) {
    if (ahead <= 0 && behind <= 0) return null;

    return (
        <span className={styles.badge} aria-hidden="true">
            {behind > 0 && (
                <span className={styles.count} data-commit-count="down">
                    <ArrowDown size={8} />
                    {behind}
                </span>
            )}
            {ahead > 0 && (
                <span className={styles.count} data-commit-count="up">
                    <ArrowUp size={8} />
                    {ahead}
                </span>
            )}
        </span>
    );
}
