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

import type { AutomationChange, AutomationDetail, AutomationListItem } from '@clowdy/protocol';
import type { AutomationsStore } from './AutomationsStore';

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
    const { changes, verifiedVersion } = automation;

    return (
        <section className={styles.bar} aria-label={m.automation_not_verified()}>
            <div className={styles.barHead}>
                <CircleWarning aria-hidden className={styles.barIcon} />
                <div className={styles.words}>
                    <Text variant="sm" weight="medium">
                        {m.automation_not_verified_title()}
                    </Text>
                    <Text variant="sm" color="secondary" wrap="anywhere">
                        <WhoConfirms store={store} automation={automation} />
                    </Text>
                </div>
                <div className={styles.barActions}>
                    {changes.length > 0 && verifiedVersion !== null && (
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
                    <VerifyButtons store={store} automation={automation} hasUnsaved={hasUnsaved} />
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

/** Who made the version that waits, for those who can confirm it, and who can confirm it for everybody else. */
export const WhoConfirms = observer(function WhoConfirms({
    store,
    automation: { updatedBy, version },
}: {
    store: AutomationsStore;
    automation: AutomationListItem;
}) {
    const admins = useAdminNames(store);
    if (store.isAdmin && version === 1)
        return updatedBy.kind === 'agent'
            ? m.automation_made_by_agent({ name: updatedBy.name })
            : m.automation_made_by({ name: updatedBy.name });
    if (store.isAdmin)
        return updatedBy.kind === 'agent'
            ? m.automation_changed_by_agent({ name: updatedBy.name })
            : m.automation_changed_by({ name: updatedBy.name });
    return admins.length > 0
        ? m.automation_can_confirm({ names: admins.join(', ') })
        : m.automation_admin_can_confirm();
});

/** Confirm, and Put back when there is a confirmed version to go back to. Only administrators have them. */
export const VerifyButtons = observer(function VerifyButtons({
    store,
    automation,
    hasUnsaved = false,
}: {
    store: AutomationsStore;
    automation: AutomationDetail;
    hasUnsaved?: boolean;
}) {
    const [acting, setActing] = useState<'confirm' | 'back'>();
    if (!store.isAdmin) return null;
    const act = async (name: 'confirm' | 'back', work: () => Promise<unknown>) => {
        setActing(name);
        await work();
        setActing(undefined);
    };
    const rest = {
        isDisabled: hasUnsaved || acting !== undefined,
        disabledReason: hasUnsaved ? m.automation_save_or_discard_first() : undefined,
    };
    return (
        <>
            {automation.verifiedVersion !== null && (
                <Button
                    size="sm"
                    variant="bordered"
                    isPending={acting === 'back'}
                    {...rest}
                    tooltip={m.automation_put_back_hint()}
                    onPress={() => void act('back', () => putBackAutomation(store, automation))}
                >
                    {m.automation_put_back()}
                </Button>
            )}
            <Button
                size="sm"
                color="primary"
                isPending={acting === 'confirm'}
                {...rest}
                onPress={() => void act('confirm', () => confirmAutomation(store, automation))}
            >
                {m.automation_confirm()}
            </Button>
        </>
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
                        {(kind === 'changed' || isPlainText(change)) &&
                            change.fields?.map(({ field, from, to }) => (
                                <span key={field} className={styles.values}>
                                    {kind === 'changed' && (
                                        <del>
                                            <Text variant="sm" color="secondary" wrap="anywhere">
                                                {changeValue(from)}
                                            </Text>
                                        </del>
                                    )}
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

/** A text that is new, such as a description. What else was added is on the graph and in the settings. */
const isPlainText = ({ kind, fields }: AutomationChange) =>
    kind === 'added' && fields?.length === 1 && typeof fields[0]!.to === 'string';

/** The people who can confirm, for somebody who cannot. */
function useAdminNames(store: AutomationsStore): string[] {
    const teamId = store.isAdmin ? undefined : store.teamId;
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
