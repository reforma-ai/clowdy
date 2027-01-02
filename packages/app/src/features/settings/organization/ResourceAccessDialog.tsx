import { Avatar } from '@clowdy/components/Avatar';
import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { Chip } from '@clowdy/components/Chip';
import { GridList, GridListItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Autopilot } from '@clowdy/icons/14';
import { type ReactNode, useEffect, useState } from 'react';

import { UserAvatar } from '../../backends/UserAvatar';
import { reasonOf } from '../../remote/remoteActions';
import styles from './ResourceAccessDialog.module.css';

import type {
    BackendMembership,
    BackendOrganizationResourceType,
    BackendResourceAccessInput,
    BackendResourceAccessMode,
    BackendUser,
} from '@clowdy/protocol';

export interface ResourceAccessValue {
    mode: BackendResourceAccessMode;
    userIds: string[];
}
export interface ResourceAccessMembers {
    users: BackendUser[];
    memberships: BackendMembership[];
    serviceUsers?: BackendUser[];
}
export interface ResourceAccessFieldsProps {
    teamId: string;
    value: ResourceAccessValue;
    onChange: (value: ResourceAccessValue) => void;
    loadMembers: () => Promise<ResourceAccessMembers>;
    resourceType?: BackendOrganizationResourceType;
    ownerUserId?: string;
    /** The user looking at it is the owner, so the texts speak to them. */
    isOwn?: boolean;
    isDisabled?: boolean;
}

export function resourceAccessSummary(mode: BackendResourceAccessMode, userIds: readonly string[] = []): string {
    if (mode === 'automations') return m.resource_access_automations();
    if (mode === 'all') return m.resource_access_all();
    if (mode === 'members') return m.resource_access_members_only();
    return m.resource_access_selected_count({ count: userIds.length });
}

type AccessListRow =
    | { kind: 'owner'; id: string; name: string; user?: BackendUser }
    | { kind: 'service'; id: string; name: string }
    | { kind: 'all'; id: '__all_members__'; name: string }
    | { kind: 'member'; id: string; name: string; member: BackendMembership; user?: BackendUser };

export function ResourceAccessFields({
    teamId,
    value,
    onChange,
    loadMembers,
    resourceType = 'machine',
    ownerUserId,
    isDisabled,
}: ResourceAccessFieldsProps) {
    const isMachine = resourceType === 'machine';
    const [people, setPeople] = useState<ResourceAccessMembers>();
    const [error, setError] = useState(false);
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        let live = true;
        setPeople(undefined);
        setError(false);
        void loadMembers()
            .then(result => {
                if (live) setPeople(result);
            })
            .catch(() => {
                if (live) setError(true);
            });
        return () => {
            live = false;
        };
    }, [teamId, loadMembers, retry]);

    const serviceUsers = isMachine ? (people?.serviceUsers ?? []) : [];
    const automationsUser = serviceUsers.find(user => user.serviceKind === 'automations');
    const automationsId = automationsUser?.id;
    const serviceIds = new Set(serviceUsers.map(user => user.id));

    const activeMembers =
        people?.memberships.filter(
            member =>
                member.teamId === teamId &&
                !serviceIds.has(member.userId) &&
                !people.users.find(user => user.id === member.userId)?.disabled
        ) ?? [];

    const ownerMembership =
        isMachine && ownerUserId ? activeMembers.find(member => member.userId === ownerUserId) : undefined;
    const ownerUser = ownerMembership ? people?.users.find(user => user.id === ownerMembership.userId) : undefined;
    const otherMembers = ownerMembership
        ? activeMembers.filter(member => member.userId !== ownerMembership.userId)
        : activeMembers;

    const allMembersChecked = value.mode === 'all' || value.mode === 'members';
    const automationsChecked =
        isMachine &&
        (value.mode === 'automations' ||
            value.mode === 'all' ||
            (value.mode === 'selected' && Boolean(automationsId && value.userIds.includes(automationsId))));
    const selectedHumanIds = value.userIds.filter(id => id !== automationsId && (!isMachine || id !== ownerUserId));

    const buildDeviceValue = (
        nextAll: boolean,
        nextAutomations: boolean,
        nextHumans: string[]
    ): ResourceAccessValue => {
        if (nextAll) {
            return { mode: nextAutomations ? 'all' : 'members', userIds: nextHumans };
        }
        if (nextAutomations && nextHumans.length === 0) {
            return { mode: 'automations', userIds: [] };
        }
        return {
            mode: 'selected',
            userIds: [...nextHumans, ...(nextAutomations && automationsId ? [automationsId] : [])],
        };
    };

    const toggleAllMembers = (checked: boolean) => {
        if (isMachine) {
            onChange(buildDeviceValue(checked, automationsChecked, selectedHumanIds));
            return;
        }
        onChange({ mode: checked ? 'all' : 'selected', userIds: selectedHumanIds });
    };

    const toggleAutomations = (checked: boolean) => {
        onChange(buildDeviceValue(allMembersChecked, checked, selectedHumanIds));
    };

    const toggleMember = (memberId: string, checked: boolean) => {
        const nextHumans = checked ? [...selectedHumanIds, memberId] : selectedHumanIds.filter(id => id !== memberId);
        if (isMachine) {
            onChange(buildDeviceValue(false, automationsChecked, nextHumans));
            return;
        }
        onChange({ mode: 'selected', userIds: nextHumans });
    };

    const rows: AccessListRow[] = [];
    if (ownerMembership) {
        rows.push({
            kind: 'owner',
            id: ownerMembership.userId,
            name: ownerUser?.name ?? ownerMembership.userId,
            user: ownerUser,
        });
    }
    for (const serviceUser of serviceUsers) {
        rows.push({
            kind: 'service',
            id: serviceUser.id,
            name: serviceUser.serviceKind === 'automations' ? m.resource_access_automations_user() : serviceUser.name,
        });
    }
    rows.push({ kind: 'all', id: '__all_members__', name: m.resource_access_all() });
    for (const member of otherMembers) {
        const user = people?.users.find(item => item.id === member.userId);
        rows.push({
            kind: 'member',
            id: member.userId,
            name: user?.name ?? member.userId,
            member,
            user,
        });
    }

    return (
        <div className={styles.members}>
            <Text variant="sm" weight="medium">
                {m.resource_access_mode()}
            </Text>
            {error ? (
                <div className={styles.failure}>
                    <Text role="alert" color="danger">
                        {m.resource_access_load_failed()}
                    </Text>
                    <Button variant="bordered" size="sm" onPress={() => setRetry(current => current + 1)}>
                        {m.common_retry()}
                    </Button>
                </div>
            ) : !people ? (
                <Text role="status" color="secondary">
                    {m.common_loading()}
                </Text>
            ) : (
                <SettingsLayout.Card divided={false} className={styles.memberCard}>
                    <GridList
                        keyboardNavigationBehavior="tab"
                        dependencies={[
                            value.mode,
                            value.userIds,
                            isDisabled,
                            ownerUserId,
                            isMachine,
                            allMembersChecked,
                            automationsChecked,
                        ]}
                        aria-label={m.resource_access_mode()}
                        className={styles.memberList}
                        items={rows}
                    >
                        {row => {
                            if (row.kind === 'all') {
                                return (
                                    <GridListItem id={row.id} textValue={row.name} className={styles.allMembersRow}>
                                        <Slot as="div" slot="label">
                                            <Checkbox
                                                aria-label={row.name}
                                                isDisabled={isDisabled}
                                                isSelected={allMembersChecked}
                                                onChange={toggleAllMembers}
                                            >
                                                <Text weight="medium">{row.name}</Text>
                                            </Checkbox>
                                        </Slot>
                                    </GridListItem>
                                );
                            }
                            if (row.kind === 'owner') {
                                return (
                                    <GridListItem id={row.id} textValue={row.name}>
                                        <Slot as="div" slot="label">
                                            <Checkbox aria-label={row.name} isDisabled isSelected>
                                                <span className={styles.member}>
                                                    <UserAvatar userId={row.id} avatar={row.user?.avatar} size="sm" />
                                                    <Text truncate>{row.name}</Text>
                                                    <Chip size="xs">{m.resource_access_owner_badge()}</Chip>
                                                </span>
                                            </Checkbox>
                                        </Slot>
                                    </GridListItem>
                                );
                            }
                            if (row.kind === 'service') {
                                return (
                                    <GridListItem id={row.id} textValue={row.name}>
                                        <Slot as="div" slot="label">
                                            <Checkbox
                                                aria-label={row.name}
                                                isDisabled={isDisabled}
                                                isSelected={automationsChecked}
                                                onChange={toggleAutomations}
                                            >
                                                <span className={styles.member}>
                                                    <Avatar size="sm" fallback={<Autopilot aria-hidden />} />
                                                    <Text truncate>{row.name}</Text>
                                                    <Chip size="xs">{m.resource_access_service_badge()}</Chip>
                                                </span>
                                            </Checkbox>
                                        </Slot>
                                    </GridListItem>
                                );
                            }
                            const checked = allMembersChecked || selectedHumanIds.includes(row.id);
                            return (
                                <GridListItem id={row.id} textValue={row.name} className={styles.memberChildRow}>
                                    <Slot as="div" slot="label">
                                        <Checkbox
                                            aria-label={row.name}
                                            isDisabled={isDisabled || allMembersChecked}
                                            isSelected={checked}
                                            onChange={next => toggleMember(row.id, next)}
                                        >
                                            <span className={styles.member}>
                                                <UserAvatar userId={row.id} avatar={row.user?.avatar} size="sm" />
                                                <Text truncate>{row.name}</Text>
                                                {row.member.role === 'admin' && (
                                                    <Chip size="xs">{m.resource_access_admin_badge()}</Chip>
                                                )}
                                            </span>
                                        </Checkbox>
                                    </Slot>
                                </GridListItem>
                            );
                        }}
                    </GridList>
                </SettingsLayout.Card>
            )}
            {people && automationsChecked && (
                <Text variant="sm" color="secondary">
                    {m.automation_readiness_space_access()}
                </Text>
            )}
        </div>
    );
}

export interface ResourceAccessDialogProps {
    title?: string;
    teamId: string;
    organizationName: string;
    resourceTitle: string;
    resourceType: BackendOrganizationResourceType;
    resourceId: string;
    initialMode: BackendResourceAccessMode;
    initialUserIds: string[];
    ownerUserId?: string;
    isOwn?: boolean;
    loadMembers: () => Promise<ResourceAccessMembers>;
    onSave: (input: BackendResourceAccessInput) => Promise<unknown>;
    onDetach?: () => Promise<unknown>;
    /** More about the resource, under who may use it. */
    details?: ReactNode;
}

export function openResourceAccessDialog(props: ResourceAccessDialogProps): void {
    openFormDialog({ width: 440, component: <ResourceAccessDialog {...props} /> });
}

export function ResourceAccessDialog(props: ResourceAccessDialogProps) {
    const { modal } = useModalContext();
    const [value, setValue] = useState<ResourceAccessValue>({ mode: props.initialMode, userIds: props.initialUserIds });
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const run = async (action: () => Promise<unknown>) => {
        if (pending) return;
        setPending(true);
        setError('');
        modal.setDismissable(false);
        try {
            await action();
            modal.cancel();
        } catch (cause) {
            setError(reasonOf(cause));
        } finally {
            setPending(false);
            modal.setDismissable(true);
        }
    };
    return (
        <DialogLayout
            className={styles.dialog}
            title={props.title ?? m.resource_access_title()}
            description={m.resource_access_description({
                resource: props.resourceTitle,
                organization: props.organizationName,
            })}
            onSubmit={() =>
                void run(() =>
                    props.onSave({ mode: value.mode, userIds: value.mode === 'selected' ? value.userIds : [] })
                )
            }
            actions={
                <>
                    {props.onDetach && (
                        <Button
                            variant="filling"
                            color="danger"
                            className={styles.remove}
                            isDisabled={pending}
                            onPress={() =>
                                openConfirmModal({
                                    title: m.desktop_remove_name({ name: props.resourceTitle }),
                                    message: m.org_devices_remove_description({ organization: props.organizationName }),
                                    confirmLabel: m.common_remove(),
                                    destructive: true,
                                    initialFocus: 'cancel',
                                    onConfirm: () => run(props.onDetach!),
                                })
                            }
                        >
                            {m.resource_access_detach()}
                        </Button>
                    )}
                    <Button type="submit" color="contrast" isPending={pending}>
                        {m.web_save_access()}
                    </Button>
                </>
            }
        >
            <ResourceAccessFields
                teamId={props.teamId}
                value={value}
                onChange={setValue}
                loadMembers={props.loadMembers}
                resourceType={props.resourceType}
                ownerUserId={props.ownerUserId}
                isOwn={props.isOwn}
                isDisabled={pending}
            />
            {props.details}
            {error && (
                <Text variant="sm" color="danger" role="alert">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
