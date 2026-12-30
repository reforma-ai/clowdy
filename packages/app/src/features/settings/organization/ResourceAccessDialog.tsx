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
import { useEffect, useState } from 'react';

import { UserAvatar } from '../../backends/UserAvatar';
import { reasonOf } from '../../remote/remoteActions';
import styles from './ResourceAccessDialog.module.css';

import type {
    BackendMembership,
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
}
export interface ResourceAccessFieldsProps {
    teamId: string;
    value: ResourceAccessValue;
    onChange: (value: ResourceAccessValue) => void;
    loadMembers: () => Promise<ResourceAccessMembers>;
    ownerUserId?: string;
    /** The user looking at it is the owner, so the texts speak to them. */
    isOwn?: boolean;
    isDisabled?: boolean;
    hideOwnerMode?: boolean;
}

export function resourceAccessSummary(
    mode: BackendResourceAccessMode,
    userIds: readonly string[] = [],
    isOwn = false
): string {
    if (mode === 'owner') return isOwn ? m.resource_access_only_me() : m.resource_access_owner();
    if (mode === 'admins') return m.resource_access_admins();
    if (mode === 'all') return m.resource_access_all();
    return m.resource_access_selected_count({ count: userIds.length });
}

export function ResourceAccessFields({
    teamId,
    value,
    onChange,
    loadMembers,
    ownerUserId,
    isOwn = false,
    isDisabled,
    hideOwnerMode = false,
}: ResourceAccessFieldsProps) {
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
    const descriptions = {
        owner: isOwn ? m.resource_access_only_me_description() : m.resource_access_owner_description(),
        admins: m.resource_access_admins_description(),
        all: m.resource_access_all_description(),
        selected: m.resource_access_selected_description(),
    };
    const items = [
        ...(!hideOwnerMode || value.mode === 'owner'
            ? [{ id: 'owner', name: resourceAccessSummary('owner', [], isOwn) }]
            : []),
        { id: 'admins', name: m.resource_access_admins() },
        { id: 'all', name: m.resource_access_all() },
        { id: 'selected', name: m.resource_access_selected() },
    ];
    const members =
        people?.memberships.filter(
            member => member.teamId === teamId && !people.users.find(user => user.id === member.userId)?.disabled
        ) ?? [];
    return (
        <>
            <FormField layout="vertical" descriptionPlacement="bottom">
                <FormField.Label>{m.resource_access_mode()}</FormField.Label>
                <FormField.Description>{descriptions[value.mode]}</FormField.Description>
                <Select
                    aria-label={m.resource_access_mode()}
                    selectedKey={value.mode}
                    isDisabled={isDisabled}
                    items={items}
                    onSelectionChange={(key: unknown) => {
                        if (items.some(item => item.id === key))
                            onChange({ ...value, mode: key as BackendResourceAccessMode });
                    }}
                >
                    {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                </Select>
            </FormField>
            {value.mode === 'selected' && (
                <div className={styles.members}>
                    {ownerUserId && !hideOwnerMode && (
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
                    ) : members.length ? (
                        <SettingsLayout.Card divided={false} className={styles.memberCard}>
                            <GridList
                                keyboardNavigationBehavior="tab"
                                dependencies={[value.userIds, isDisabled, ownerUserId, hideOwnerMode]}
                                aria-label={m.resource_access_selected()}
                                className={styles.memberList}
                                items={members}
                            >
                                {member => {
                                    const user = people.users.find(item => item.id === member.userId);
                                    const owner = !hideOwnerMode && member.userId === ownerUserId;
                                    return (
                                        <GridListItem id={member.userId} textValue={user?.name ?? member.userId}>
                                            <Slot as="div" slot="label">
                                                <Checkbox
                                                    aria-label={user?.name ?? member.userId}
                                                    isDisabled={isDisabled || owner}
                                                    isSelected={owner || value.userIds.includes(member.userId)}
                                                    onChange={checked =>
                                                        onChange({
                                                            ...value,
                                                            userIds: checked
                                                                ? [...value.userIds, member.userId]
                                                                : value.userIds.filter(id => id !== member.userId),
                                                        })
                                                    }
                                                >
                                                    <span className={styles.member}>
                                                        <UserAvatar
                                                            userId={member.userId}
                                                            avatar={user?.avatar}
                                                            size="sm"
                                                        />
                                                        <Text truncate>{user?.name ?? member.userId}</Text>
                                                        {owner ? (
                                                            <Chip size="xs">{m.resource_access_owner_badge()}</Chip>
                                                        ) : (
                                                            member.role === 'admin' && (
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
    teamId: string;
    organizationName: string;
    resourceTitle: string;
    resourceType: string;
    resourceId: string;
    initialMode: BackendResourceAccessMode;
    initialUserIds: string[];
    ownerUserId?: string;
    isOwn?: boolean;
    loadMembers: () => Promise<ResourceAccessMembers>;
    onSave: (input: BackendResourceAccessInput) => Promise<unknown>;
    onDetach?: () => Promise<unknown>;
    hideOwnerMode?: boolean;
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
            title={m.resource_access_title()}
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
                <Button type="submit" color="contrast" isPending={pending}>
                    {m.web_save_access()}
                </Button>
            }
        >
            <ResourceAccessFields
                teamId={props.teamId}
                value={value}
                onChange={setValue}
                loadMembers={props.loadMembers}
                ownerUserId={props.ownerUserId}
                isOwn={props.isOwn}
                hideOwnerMode={props.hideOwnerMode}
                isDisabled={pending}
            />
            {props.onDetach && (
                <div className={styles.removal}>
                    <Text variant="sm" color="secondary" className={styles.removalText}>
                        {m.resource_access_detach_note()}
                    </Text>
                    <ConfirmButton
                        variant="bordered"
                        size="sm"
                        confirmVariant="filled"
                        confirmColor="danger"
                        confirmLabel={m.web_confirm_removal()}
                        isDisabled={pending}
                        onConfirm={() => run(props.onDetach!)}
                    >
                        {m.resource_access_detach()}
                    </ConfirmButton>
                </div>
            )}
            {error && (
                <Text variant="sm" color="danger" role="alert">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
