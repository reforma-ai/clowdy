import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { Text } from '@clowdy/components/Text';
import { Refresh } from '@clowdy/icons/14';
import { useId } from 'react';

import styles from './GitHubSetup.module.css';

import type { ReactNode } from 'react';

/** The frame of a notice in Source control about how the repository's site is reached. `access` is the choice between ways to reach it, on top. */
export function ForgeCard({
    ariaLabel,
    access,
    children,
}: {
    ariaLabel: string;
    access?: ReactNode;
    children: ReactNode;
}) {
    return (
        <Card
            variant="bordered"
            size="sm"
            padding="md"
            className={styles.group}
            gap="md"
            align="stretch"
            role="group"
            aria-label={ariaLabel}
        >
            {access}
            {children}
        </Card>
    );
}

export function ForgeCardHeader({
    id,
    icon,
    title,
    description,
}: {
    id?: string;
    icon: ReactNode;
    title: string;
    description?: string;
}) {
    return (
        <div className={styles.header}>
            <span className={styles.icon} aria-hidden="true">
                {icon}
            </span>
            <div className={styles.copy}>
                <Text id={id} variant="sm" weight="medium" role="status">
                    {title}
                </Text>
                {description && (
                    <Text variant="xs" color="secondary">
                        {description}
                    </Text>
                )}
            </div>
        </div>
    );
}

export interface ForgeSetupCardProps {
    ariaLabel: string;
    access?: ReactNode;
    icon: ReactNode;
    title: string;
    description: string;
    /** What went wrong, above the buttons. */
    notice?: ReactNode;
    setupLabel: string;
    recheckLabel: string;
    recheckPending: boolean;
    onSetup: () => void;
    onRecheck: () => void;
}

/** Shared card layout for missing CLI or sign-in setup notices in Source control. */
export function ForgeSetupCard({
    ariaLabel,
    access,
    icon,
    title,
    description,
    notice,
    setupLabel,
    recheckLabel,
    recheckPending,
    onSetup,
    onRecheck,
}: ForgeSetupCardProps) {
    const statusId = useId();

    return (
        <ForgeCard ariaLabel={ariaLabel} access={access}>
            <ForgeCardHeader id={statusId} icon={icon} title={title} description={description} />
            {notice}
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
                    iconOnly
                    className={styles.recheck}
                    aria-label={recheckLabel}
                    tooltip={recheckLabel}
                    tooltipPlacement="bottom"
                    isDisabled={recheckPending}
                    onPress={onRecheck}
                >
                    <Refresh aria-hidden="true" />
                </Button>
            </div>
        </ForgeCard>
    );
}
