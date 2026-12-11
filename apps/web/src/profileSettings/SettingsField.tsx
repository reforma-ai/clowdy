import { Text } from '@clowdy/components/Text';

import styles from './ProfileSettings.module.css';

import type { ReactNode } from 'react';

export function Field({ label, description, children }: { label: string; description?: string; children: ReactNode }) {
    return (
        <div className={styles.field}>
            <div className={styles.fieldLabel}>
                <Text weight={500}>{label}</Text>
                {description && (
                    <Text variant="sm" color="secondary">
                        {description}
                    </Text>
                )}
            </div>
            <div className={styles.control}>{children}</div>
        </div>
    );
}
