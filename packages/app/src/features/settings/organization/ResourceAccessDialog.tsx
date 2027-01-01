import { Avatar } from '@clowdy/components/Avatar';
import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { FormField } from '@clowdy/components/FormField';
import { GridList, GridListItem, ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Autopilot } from '@clowdy/icons/14';
import { useEffect, useState } from 'react';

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

type SelectableMemberEntry =
    | { kind: 'service'; id: string; name: string }
    | { kind: 'human'; id: string; name: string; member: BackendMembership; user?: BackendUser };

export function ResourceAccessFields({
    teamId,
    value,
    onChange,
    loadMembers,
    resourceType = 'machine',
    ownerUserId,
    isOwn = false,
    isDisabled,
}: ResourceAccessFieldsProps) {
    const isMachine = resourceType === 'machine';
    const [people, setPeople] = useState<ResourceAccessMembers>();
    const [error, setError] = useState(false);
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        if (value.mode !== 'selected') return;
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
    }, [teamId, loadMembers, retry, value.mode]);
    const descriptions: Record<BackendResourceAccessMode, string> = {
        automations: isOwn
            ? m.resource_access_automations_own_description()
            : m.resource_access_automations_description(),
        all: m.resource_access_all_description(),
        members: m.resource_access_members_only_description(),
        selected: m.resource_access_selected_description(),
    };
    const items = [
        ...(isMachine ? [{ id: 'automations', name: m.resource_access_automations() }] : []),
        { id: 'all', name: m.resource_access_all() },
        { id: 'selected', name: m.resource_access_selected() },
    ];
    const selectKey = value.mode === 'members' ? 'all' : value.mode;
    const serviceEntries: SelectableMemberEntry[] = isMachine
        ? (people?.serviceUsers ?? []).map(serviceUser => ({
              kind: 'service' as const,
              id: serviceUser.id,
              name: serviceUser.serviceKind === 'automations' ? m.resource_access_automations_user() : serviceUser.name,
          }))
        : [];
    const serviceIds = new Set(serviceEntries.map(entry => entry.id));
    const humanEntries: SelectableMemberEntry[] = (
        people?.memberships.filter(
            member =>
                member.teamId === teamId &&
                !serviceIds.has(member.userId) &&
                !people.users.find(user => user.id === member.userId)?.disabled
        ) ?? []
    ).map(member => {
        const user = people?.users.find(item => item.id === member.userId);
        return {
            kind: 'human' as const,
            id: member.userId,
            name: user?.name ?? member.userId,
            member,
            user,
        };
    });
    const entries = [...serviceEntries, ...humanEntries];
    return (
        <>
            <FormField layout="vertical" descriptionPlacement="bottom">
                <FormField.Label>{m.resource_access_mode()}</FormField.Label>
                <FormField.Description>{descriptions[value.mode]}</FormField.Description>
                <Select
                    aria-label={m.resource_access_mode()}
                    selectedKey={selectKey}
                    isDisabled={isDisabled}
                    items={items}
                    onSelectionChange={(key: unknown) => {
                        if (!items.some(item => item.id === key)) return;
                        if (key === 'all') {
                            onChange({ ...value, mode: value.mode === 'members' ? 'members' : 'all' });
                            return;
                        }
                        onChange({ ...value, mode: key as BackendResourceAccessMode });
                    }}
                >
                    {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                </Select>
            </FormField>
            {isMachine && (value.mode === 'all' || value.mode === 'members') && (
                <Checkbox
                    isSelected={value.mode === 'all'}
                    isDisabled={isDisabled}
                    onChange={checked => onChange({ ...value, mode: checked ? 'all' : 'members' })}
                >
                    {m.resource_access_allow_automations()}
                </Checkbox>
            )}
            {value.mode === 'selected' && (
                <div className={styles.members}>
                    {ownerUserId && isMachine && (
                        <Text variant="sm" color="secondary">
                            {isOwn ? m.resource_access_only_me_note() : m.resource_access_owner_note()}
                        </Text>
                    )}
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
                    ) : entries.length ? (
                        <SettingsLayout.Card divided={false} className={styles.memberCard}>
                            <GridList
                                keyboardNavigationBehavior="tab"
                                dependencies={[value.userIds, isDisabled, ownerUserId, isMachine]}
                                aria-label={m.resource_access_selected()}
                                className={styles.memberList}
                                items={entries}
                            >
                                {entry => {
                                    const owner = entry.kind === 'human' && isMachine && entry.id === ownerUserId;
                                    return (
                                        <GridListItem id={entry.id} textValue={entry.name}>
                                            <Slot as="div" slot="label">
                                                <Checkbox
                                                    aria-label={entry.name}
                                                    isDisabled={isDisabled || owner}
                                                    isSelected={owner || value.userIds.includes(entry.id)}
                                                    onChange={checked =>
                                                        onChange({
                                                            ...value,
                                                            userIds: checked
                                                                ? [...value.userIds, entry.id]
                                                                : value.userIds.filter(id => id !== entry.id),
                                                        })
                                                    }
                                                >
                                                    <span className={styles.member}>
                                                        {entry.kind === 'service' ? (
                                                            <Avatar size="sm" fallback={<Autopilot aria-hidden />} />
                                                        ) : (
                                                            <UserAvatar
                                                                userId={entry.id}
                                                                avatar={entry.user?.avatar}
                                                                size="sm"
                                                            />
                                                        )}
                                                        <Text truncate>{entry.name}</Text>
                                                        {entry.kind === 'service' ? (
                                                            <Chip size="xs">{m.resource_access_service_badge()}</Chip>
                                                        ) : owner ? (
                                                            <Chip size="xs">{m.resource_access_owner_badge()}</Chip>
                                                        ) : (
                                                            entry.member.role === 'admin' && (
                                                                <Chip size="xs">{m.resource_access_admin_badge()}</Chip>
                                                            )
                                                        )}
                                                    </span>
                                                </Checkbox>
                                            </Slot>
                                        </GridListItem>
                                    );
                                }}
                            </GridList>
                        </SettingsLayout.Card>
                    ) : (
                        <Text color="secondary">{m.resource_access_no_members()}</Text>
                    )}
                </div>
            )}
        </>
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
                        <ConfirmButton
                            variant="filling"
                            color="danger"
                            confirmVariant="filled"
                            confirmColor="danger"
                            confirmLabel={m.web_confirm_removal()}
                            className={styles.remove}
                            isDisabled={pending}
                            onConfirm={() => run(props.onDetach!)}
                        >
                            {m.resource_access_detach()}
                        </ConfirmButton>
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
            {error && (
                <Text variant="sm" color="danger" role="alert">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
