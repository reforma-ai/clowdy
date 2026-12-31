import { ArrowUp } from '@clowdy/icons/8';

import styles from './CommitCountBadge.module.css';

export function CommitCountBadge({ ahead, tone = 'secondary' }: { ahead: number; tone?: 'secondary' | 'warning' }) {
    if (ahead <= 0) return null;

    return (
        <span className={styles.badge} data-tone={tone !== 'secondary' ? tone : undefined} aria-hidden="true">
            <span className={styles.count} data-commit-count="up">
                <ArrowUp size={8} />
                {ahead}
            </span>
        </span>
    );
}
