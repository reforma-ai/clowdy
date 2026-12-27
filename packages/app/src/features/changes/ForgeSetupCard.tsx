import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Refresh } from '@clowdy/icons/14';
import { useId } from 'react';

import styles from './GitHubSetup.module.css';

import type { ReactNode } from 'react';

export interface ForgeSetupCardProps {
    ariaLabel: string;
    icon: ReactNode;
    title: string;
    description: string;
    setupLabel: string;
    recheckLabel: string;
    recheckPending: boolean;
    onSetup: () => void;
    onRecheck: () => void;
}

/** Shared card layout for missing CLI or sign-in setup notices in Source control. */
export function ForgeSetupCard({
    ariaLabel,
    icon,
    title,
    description,
    setupLabel,
    recheckLabel,
    recheckPending,
    onSetup,
    onRecheck,
}: ForgeSetupCardProps) {
    const statusId = useId();

    return (
        <Card
            variant="bordered"
            size="sm"
            padding="md"
            className={styles.group}
            gap="md"
            align="start"
            role="group"
            aria-label={ariaLabel}
        >
            <div className={styles.header}>
                <span className={styles.icon} aria-hidden="true">
                    {icon}
                </span>
                <div className={styles.copy}>
                    <Text id={statusId} variant="sm" weight="medium" role="status">
                        {title}
                    </Text>
                    <Text variant="xs" color="secondary">
                        {description}
                    </Text>
                </div>
            </div>
            <div className={styles.actions}>
                <Button
                    size="sm"
                    variant="bordered"
                    color="secondary"
                    className={styles.setup}
                    aria-describedby={statusId}
                    onPress={onSetup}
                >
                    {setupLabel}
                </Button>
                <Button
                    size="sm"
                    variant="transparent"
                    color="secondary"
                    className={styles.recheck}
                    aria-label={recheckLabel}
                    isDisabled={recheckPending}
                    onPress={onRecheck}
                >
                    <Refresh aria-hidden="true" />
                    {m.desktop_recheck()}
                </Button>
            </div>
        </Card>
    );
}
