import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleMotionContent } from '@clowdy/components/Collapsible';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronRight, CircleWarning } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import styles from './Automations.module.css';
import { confirmAutomation, putBackAutomation } from './actions';
import { useAutomations } from './context';
import { changeFields, changeTitle, changeValue, changeWord } from './text';

import type { AutomationChange, AutomationDetail } from '@clowdy/protocol';

/** The latest version waits for an administrator: what changed since the one that was confirmed, and what to do with it. */
export const NotVerified = observer(function NotVerified({
    automation,
    hasUnsaved,
    onSelect,
}: {
    automation: AutomationDetail;
    /** The person is editing it, and saving confirms it too. */
    hasUnsaved: boolean;
    onSelect: (stepId: string) => void;
}) {
    const { store } = useAutomations();
    const [isOpen, setOpen] = useState(false);
    const [acting, setActing] = useState<'confirm' | 'back'>();
    const admins = useAdminNames(store.isAdmin ? undefined : store.teamId);
    const { changes, verifiedVersion, updatedBy } = automation;
    const isFirst = verifiedVersion === null;
    const who =
        updatedBy.kind === 'agent'
            ? m.automation_changed_by_agent({ name: updatedBy.name })
            : m.automation_changed_by({ name: updatedBy.name });
    const act = async (name: 'confirm' | 'back', work: () => Promise<unknown>) => {
        setActing(name);
        await work();
        setActing(undefined);
    };

    return (
        <section className={styles.bar} aria-label={m.automation_not_verified()}>
            <div className={styles.barHead}>
                <CircleWarning aria-hidden className={styles.barIcon} />
                <div className={styles.words}>
                    <Text variant="sm" weight="medium">
                        {m.automation_not_verified_title()}
                    </Text>
                    <Text variant="sm" color="secondary" wrap="anywhere">
                        {store.isAdmin
                            ? who
                            : admins.length > 0
                              ? m.automation_can_confirm({ names: admins.join(', ') })
                              : m.automation_admin_can_confirm()}
                    </Text>
                </div>
                <div className={styles.barActions}>
                    {changes.length > 0 && !isFirst && (
                        <Button
                            size="sm"
                            variant="filling"
                            color="secondary"
                            aria-expanded={isOpen}
                            onPress={() => setOpen(open => !open)}
                        >
                            {m.automation_changes_count({ count: changes.length })}
                            {isOpen ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                        </Button>
                    )}
                    {store.isAdmin && !isFirst && (
                        <Button
                            size="sm"
                            variant="bordered"
                            isPending={acting === 'back'}
                            isDisabled={hasUnsaved || acting !== undefined}
                            disabledReason={hasUnsaved ? m.automation_save_or_discard_first() : undefined}
                            tooltip={m.automation_put_back_hint()}
                            onPress={() => void act('back', () => putBackAutomation(store, automation))}
                        >
                            {m.automation_put_back()}
                        </Button>
                    )}
                    {store.isAdmin && (
                        <Button
                            size="sm"
                            color="primary"
                            isPending={acting === 'confirm'}
                            isDisabled={hasUnsaved || acting !== undefined}
                            disabledReason={hasUnsaved ? m.automation_save_or_discard_first() : undefined}
                            onPress={() => void act('confirm', () => confirmAutomation(store, automation))}
                        >
                            {m.automation_confirm()}
                        </Button>
                    )}
                </div>
            </div>
            <Collapsible open={isOpen} onOpenChange={setOpen}>
                <CollapsibleMotionContent>
                    <ChangeList changes={changes} onSelect={onSelect} />
                </CollapsibleMotionContent>
            </Collapsible>
        </section>
    );
});

/** Each difference: what it is about, what was done to it, and the values before and after. */
export function ChangeList({
    changes,
    onSelect,
}: {
    changes: readonly AutomationChange[];
    onSelect?: (stepId: string) => void;
}) {
    return (
        <ul className={styles.changes}>
            {changes.map(change => {
                const { kind, stepId, path } = change;
                const fields = changeFields(change);
                const title = changeTitle(change);
                return (
                    <li key={`${path}:${kind}:${stepId ?? ''}`} className={styles.change}>
                        <span className={styles.changeHead}>
                            {stepId && kind !== 'removed' && onSelect ? (
                                <Button
                                    size="xs"
                                    variant="filling"
                                    color="secondary"
                                    className={styles.changeStep}
                                    onPress={() => onSelect(stepId)}
                                >
                                    {title}
                                </Button>
                            ) : (
                                <Text variant="sm" weight="medium" wrap="anywhere">
                                    {title}
                                </Text>
                            )}
                            <Text variant="sm" color="secondary">
                                {fields ? `${changeWord(change)}: ${fields}` : changeWord(change)}
                            </Text>
                        </span>
                        {kind === 'changed' &&
                            change.fields?.map(({ field, from, to }) => (
                                <span key={field} className={styles.values}>
                                    <del>
                                        <Text variant="sm" color="secondary" wrap="anywhere">
                                            {changeValue(from)}
                                        </Text>
                                    </del>
                                    <ins>
                                        <Text variant="sm" wrap="anywhere">
                                            {changeValue(to)}
                                        </Text>
                                    </ins>
                                </span>
                            ))}
                    </li>
                );
            })}
        </ul>
    );
}

/** The people who can confirm, for somebody who cannot. */
function useAdminNames(teamId: string | undefined): string[] {
    const { store } = useAutomations();
    const [names, setNames] = useState<string[]>([]);
    useEffect(() => {
        if (!teamId) return;
        let isOpen = true;
        void store.backends
            .request<{
                users: { id: string; name: string }[];
                memberships: { userId: string; teamId: string; role: string }[];
            }>(store.connectionId, 'GET', `/v1/members?teamId=${encodeURIComponent(teamId)}`)
            .then(
                ({ users, memberships }) => {
                    const admins = new Set(
                        memberships
                            .filter(item => item.teamId === teamId && item.role === 'admin')
                            .map(item => item.userId)
                    );
                    if (isOpen) setNames(users.filter(({ id }) => admins.has(id)).map(({ name }) => name));
                },
                () => undefined
            );
        return () => {
            isOpen = false;
        };
    }, [store, teamId]);
    return names;
}
