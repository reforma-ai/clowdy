import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleMotionContent } from '@clowdy/components/Collapsible';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronRight, CircleWarning } from '@clowdy/icons/14';
import { flattenAutomationSteps } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { Clamp } from '../../stream/Clamp';
import styles from './Automations.module.css';
import { confirmAutomation, putBackAutomation, switchAutomation } from './actions';
import { useAutomations } from './context';
import { nameOfChoice, useTaskChoices } from './taskChoices';
import { type ChangeRow, changeRows, changeTitle, changeWord, isStopped, problemText, stepTitle } from './text';

import type { AutomationChange, AutomationDetail, AutomationDocument, AutomationListItem } from '@clowdy/protocol';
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
    // What is confirmed is in sight from the start.
    const [isOpen, setOpen] = useState(true);
    const { changes, verifiedVersion, document } = automation;
    const isNew = verifiedVersion === null;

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
                    {changes.length > 0 && (
                        <Button
                            size="sm"
                            variant="filling"
                            color="secondary"
                            aria-expanded={isOpen}
                            onPress={() => setOpen(open => !open)}
                        >
                            {isNew
                                ? m.automation_what_it_does()
                                : m.automation_changes_count({ count: changes.length })}
                            {isOpen ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                        </Button>
                    )}
                    <VerifyButtons store={store} automation={automation} hasUnsaved={hasUnsaved} />
                </div>
            </div>
            <Collapsible open={isOpen} onOpenChange={setOpen}>
                <CollapsibleMotionContent>
                    <Scrollable className={styles.barList} edgeFade>
                        <ChangeList
                            // The name of a new one is the title of the page.
                            changes={isNew ? changes.filter(({ part }) => part !== 'name') : changes}
                            document={document}
                            store={store}
                            isNew={isNew}
                            onSelect={onSelect}
                        />
                    </Scrollable>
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

/** A confirmed automation that is off and has a start of its own: Confirm alone does not make it start. */
export const isLeftOff = ({ enabled, version, verifiedVersion, triggers }: AutomationListItem) =>
    !enabled && version === verifiedVersion && triggers.some(({ type }) => type !== 'manual');

/** Turns on what was just confirmed. Only administrators have it. */
export const TurnOnButton = observer(function TurnOnButton({
    store,
    automation,
}: {
    store: AutomationsStore;
    automation: AutomationListItem;
}) {
    const [isPending, setPending] = useState(false);
    if (!store.isAdmin) return null;
    const turnOn = async () => {
        setPending(true);
        await switchAutomation(store, automation, true);
        setPending(false);
    };
    return (
        <Button
            size="sm"
            color="primary"
            isPending={isPending}
            isDisabled={isStopped(automation)}
            disabledReason={problemText(automation)}
            onPress={() => void turnOn()}
        >
            {m.automation_turn_on()}
        </Button>
    );
});

/** The lines of a long text that show until the person opens the rest. */
const TEXT_LINES = 6;

/**
 * Each difference: what it is about, what was done to it, and every value before and after. This is what an administrator confirms, so nothing is left out: only the long
 * texts are folded, and they say how much is hidden.
 */
export const ChangeList = observer(function ChangeList({
    changes,
    document,
    store,
    isNew = false,
    onSelect,
}: {
    changes: readonly AutomationChange[];
    /** Where the steps have their names. */
    document: AutomationDocument;
    /** With it an ID that stands for one of two things with the same name is said by its name. */
    store?: AutomationsStore;
    /** There is nothing to compare with, so "Added" says nothing. */
    isNew?: boolean;
    onSelect?: (stepId: string) => void;
}) {
    const choices = useTaskChoices(
        store,
        changes.some(({ part, fields }) => part === 'trigger' && fields?.some(({ field }) => field === 'when'))
    )?.value;
    const names = new Map(flattenAutomationSteps(document.flow).map(({ id, step }) => [id, stepTitle(step)]));
    return (
        <ul className={styles.changes}>
            {changes.map(change => {
                const { kind, stepId, path } = change;
                const title = changeTitle(change);
                return (
                    <li key={`${path}:${kind}:${stepId ?? ''}`} className={styles.change} data-change={path}>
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
                            {!isNew && (
                                <Text variant="sm" color="secondary">
                                    {changeWord(change)}
                                </Text>
                            )}
                        </span>
                        {changeRows(change, names, nameOfChoice(choices)).map(row => (
                            <div
                                key={row.field}
                                className={styles.changeRow}
                                data-field={row.field}
                                data-short={isShort(row) || undefined}
                            >
                                {row.label && (
                                    <Text variant="sm" color="secondary">
                                        {row.label}
                                    </Text>
                                )}
                                <div className={styles.values}>
                                    {row.from !== undefined && (
                                        <del>
                                            <ChangeText row={row} text={row.from} color="secondary" />
                                        </del>
                                    )}
                                    {row.to !== undefined && (
                                        <ins>
                                            <ChangeText row={row} text={row.to} />
                                        </ins>
                                    )}
                                </div>
                            </div>
                        ))}
                    </li>
                );
            })}
        </ul>
    );
});

/** One value of a few words stands beside its name. */
const isShort = ({ label, field, from, to, canFold }: ChangeRow) =>
    label !== undefined && from === undefined && field !== 'run' && !canFold && !to?.includes('\n');

function ChangeText({ row, text, color }: { row: ChangeRow; text: string; color?: 'secondary' }) {
    const words = (
        <Text
            variant="sm"
            color={color}
            wrap="anywhere"
            whitespace="pre-wrap"
            className={row.field === 'run' ? styles.command : undefined}
        >
            {text}
        </Text>
    );
    return row.canFold ? (
        <Clamp lines={TEXT_LINES} moreLabel={count => m.automation_show_lines({ count })} align="start">
            {words}
        </Clamp>
    ) : (
        words
    );
}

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
