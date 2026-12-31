import { GridListHeader, GridListItem, GridListSection } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { ChevronRight } from '@clowdy/icons/8';

import styles from './CheckoutOverview.module.css';

import type { ReactNode } from 'react';

export interface CheckoutOverviewRow {
    id: string;
    title: string;
    detail?: string;
    icon: ReactNode;
    tone?: 'danger' | 'warning' | 'accent' | 'success';
    onAction?: () => void;
}

export function CheckoutOverviewSection({ title, rows }: { title: string; rows: readonly CheckoutOverviewRow[] }) {
    return (
        <GridListSection className={styles.section} id={title}>
            <GridListHeader className={styles.sectionHeader}>
                <Text as="h3" variant="heading-5">
                    {title}
                </Text>
            </GridListHeader>
            {rows.map(row => (
                <GridListItem
                    key={row.id}
                    id={row.id}
                    text={row.title}
                    icon={
                        <span className={styles.rowIcon} aria-hidden="true">
                            {row.icon}
                        </span>
                    }
                    description={row.detail}
                    stacked={!!row.detail}
                    data-align="center"
                    data-tone={row.tone}
                    className={styles.row}
                    plateless={!row.onAction}
                    onAction={row.onAction}
                    endAffix={row.onAction && <ChevronRight aria-hidden="true" />}
                />
            ))}
        </GridListSection>
    );
}
