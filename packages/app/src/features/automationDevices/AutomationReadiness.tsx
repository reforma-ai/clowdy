import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle, CircleCheck, CircleWarning } from '@clowdy/icons/14';

import { formatAgo } from '../tasks/taskView';
import styles from './AutomationReadiness.module.css';
import { CHECK_LABELS, checkLines, fixerText } from './readinessText';

import type { AutomationCheckAnswer } from '@clowdy/protocol';
import type { AutomationReadinessState } from './useAutomationReadiness';

const ICONS: Record<AutomationCheckAnswer, typeof CircleCheck> = {
    yes: CircleCheck,
    no: CircleWarning,
    unknown: AttentionCircle,
};

/** Whether a device is ready for automations: each check with what is missing and who can put it right. */
export function AutomationReadiness({ device, isChecking, hasFailed, check }: AutomationReadinessState) {
    return (
        <section className={styles.readiness} aria-label={m.automation_readiness_title()}>
            <div className={styles.head}>
                <Text variant="sm" weight="medium">
                    {m.automation_readiness_title()}
                </Text>
                <span role="status">
                    {isChecking ? (
                        <Text variant="sm" color="secondary">
                            <Shimmer>{m.automation_readiness_checking()}</Shimmer>
                        </Text>
                    ) : (
                        device?.readiness.checkedAt !== undefined && (
                            <Text variant="sm" color="secondary">
                                {m.automation_readiness_checked({
                                    time: formatAgo(device.readiness.checkedAt, Date.now()),
                                })}
                            </Text>
                        )
                    )}
                </span>
            </div>
            {hasFailed && (
                <Text role="alert" color="danger" variant="sm">
                    {m.automation_readiness_failed()}
                </Text>
            )}
            {device && (
                <SettingsLayout.Card>
                    {device.readiness.checks.map(entry => {
                        const Icon = ICONS[entry.answer];
                        const fixer = fixerText(entry, device.ownerName);
                        return (
                            <SettingsLayout.Row
                                key={entry.id}
                                data-answer={entry.answer}
                                icon={
                                    <span className={styles.mark} data-answer={entry.answer}>
                                        <Icon aria-hidden />
                                    </span>
                                }
                                title={CHECK_LABELS[entry.id]()}
                                description={
                                    <span className={styles.lines}>
                                        {checkLines(entry, device.readiness).map(line => (
                                            <span key={line}>{line}</span>
                                        ))}
                                        {fixer && <span>{fixer}</span>}
                                    </span>
                                }
                            />
                        );
                    })}
                </SettingsLayout.Card>
            )}
            <div>
                <Button variant="filled" size="sm" isDisabled={isChecking} onPress={check}>
                    {m.automation_readiness_check_again()}
                </Button>
            </div>
        </section>
    );
}
