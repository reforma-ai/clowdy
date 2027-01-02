import { Alert, AlertAction, AlertDescription, AlertTitle } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { PanelEmptyState } from '@clowdy/components/Panel';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { CircleCheck, CircleMinus, CircleWarning, HelpCircle, Oclock } from '@clowdy/icons/14';
import { ArrowLeft } from '@clowdy/icons/16';

import { titleWhenCut } from '../../shared/titleWhenCut';
import styles from './Automations.module.css';
import { RUN_STATES } from './text';

import type { AutomationRunState, AutomationStepState } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { AutomationsFailure } from './automationsApi';

/** The line over every page of the section: where it is, and what can be done there. */
export function SectionHead({
    children,
    onBack,
    backLabel,
}: {
    children: ReactNode;
    onBack?: () => void;
    backLabel?: string;
}) {
    return (
        <header className={styles.head} data-conversation-header>
            {onBack && (
                <Button
                    size="sm"
                    variant="filling"
                    color="secondary"
                    iconOnly
                    className={styles.back}
                    aria-label={backLabel}
                    tooltip={backLabel}
                    onPress={onBack}
                >
                    <ArrowLeft />
                </Button>
            )}
            {children}
        </header>
    );
}

export function HeadTitle({ children }: { children: string }) {
    return (
        <Text as="h1" variant="heading-4" truncate className={styles.headTitle} onPointerEnter={titleWhenCut(children)}>
            {children}
        </Text>
    );
}

/** `handed`: a script that failed while its run went on, so it is neither well nor wrong. */
type ShownState = AutomationRunState | AutomationStepState | 'handed';

const STATE_ICONS: Partial<Record<ShownState, typeof Oclock>> = {
    queued: Oclock,
    waiting_device: Oclock,
    pending: Oclock,
    waiting_user: HelpCircle,
    succeeded: CircleCheck,
    failed: CircleWarning,
    handed: CircleWarning,
    cancelled: CircleMinus,
    skipped: CircleMinus,
};

/** The state of a run or a step as an icon. The words stand beside it, or in the name of its row. */
export function StateIcon({ state }: { state: ShownState }) {
    const Icon = STATE_ICONS[state];
    return Icon ? (
        <Icon aria-hidden className={styles.stateIcon} data-state={state} />
    ) : (
        <Spinner role="presentation" aria-label={undefined} className={styles.stateIcon} data-state={state} />
    );
}

/** `isForYou`: the run waits, and calls this person. */
export function RunStateChip({ state, isForYou }: { state: AutomationRunState; isForYou?: boolean }) {
    const { label, tone } = RUN_STATES[state];
    return (
        <Chip tone={tone} shape="pill" className={styles.still}>
            {isForYou && state === 'waiting_user' ? m.automation_state_waiting_you() : label()}
        </Chip>
    );
}

/** A page with nothing to show because Cloud gave nothing. */
export function FailedState({ failure, onRetry }: { failure: AutomationsFailure; onRetry: () => void }) {
    const isClosed = failure.kind === 'no_access';
    return (
        <PanelEmptyState
            title={
                isClosed
                    ? m.automation_no_access()
                    : failure.kind === 'away'
                      ? m.automation_cloud_away()
                      : m.automation_load_failed()
            }
            description={
                isClosed
                    ? m.automation_no_access_description()
                    : failure.kind === 'other'
                      ? failure.message
                      : m.automation_cloud_away_description()
            }
            action={
                <Button variant="bordered" onPress={onRetry}>
                    {m.desktop_retry()}
                </Button>
            }
        />
    );
}

/** A note over a page about all of it, with what can be done. */
export function PageNote({
    color = 'secondary',
    title,
    children,
    action,
    role = 'status',
}: {
    color?: 'secondary' | 'warning' | 'danger' | 'primary';
    title: string;
    children?: ReactNode;
    action?: ReactNode;
    role?: 'status' | 'alert';
}) {
    return (
        <div className={styles.note}>
            <Alert color={color} role={role}>
                <AlertTitle>{title}</AlertTitle>
                {children && <AlertDescription>{children}</AlertDescription>}
                {action && <AlertAction>{action}</AlertAction>}
            </Alert>
        </div>
    );
}
