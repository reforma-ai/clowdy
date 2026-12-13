import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { CopyButton } from '@clowdy/components/CopyButton';
import { GridList, GridListItem, ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clowdy/components/Table';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { auth, type Session } from '../auth';
import { formatTime } from '../time';
import styles from './Administration.module.css';
import { SettingsLayout } from './AdminSettings';
import { UserAvatar } from './UserAvatar';

import type { BackendInvitation, BackendMembership, BackendSpace, BackendUser } from '@clowdy/protocol';

type Scope = { role: 'admin' | 'member'; spaceAccess: 'all' | 'selected'; spaceIds?: string[] };
const defaults: Scope = { role: 'member', spaceAccess: 'all' };

/** What a role and its Space access come to, in a few words: `Member, 2 Spaces`. */
function scopeSummary({ role, spaceAccess, spaceIds }: Scope) {
    if (role === 'admin') return m.web_administrator();
    if (spaceAccess === 'all') return m.web_member_all_spaces();
    const count = spaceIds?.length ?? 0;
    return m.web_member_spaces({ count });
}

const INVITATION_STATES: Record<BackendInvitation['state'], string> = {
    get pending() {
        return m.web_pending();
    },
    get accepted() {
        return m.web_accepted();
    },
    get revoked() {
        return m.web_revoked();
    },
    get expired() {
        return m.web_expired();
    },
};

export function ScopeFields({
    value,
    change,
    spaces,
    disabled,
}: {
    value: Scope;
    change: (value: Scope) => void;
    spaces: BackendSpace[];
    disabled: boolean;
}) {
    return (
        <>
            <SettingsLayout.Row
                title={m.web_role()}
                description={
                    value.role === 'admin'
                        ? m.web_manages_people_and_policy_with_access_to_every_space()
                        : m.web_works_in_the_spaces_you_choose()
                }
                controlWidth="14rem"
            >
                <Select
                    selectedKey={value.role}
                    isDisabled={disabled}
                    onSelectionChange={(key: unknown) =>
                        change(key === 'admin' ? { role: 'admin', spaceAccess: 'all' } : { ...value, role: 'member' })
                    }
                    items={[
                        {
                            id: 'member',
                            get name() {
                                return m.web_member();
                            },
                        },
                        {
                            id: 'admin',
                            get name() {
                                return m.web_administrator();
                            },
                        },
                    ]}
                >
                    {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                </Select>
            </SettingsLayout.Row>
            {value.role !== 'admin' && (
                <SettingsLayout.Row
                    title={m.web_space_access()}
                    description={
                        value.spaceAccess === 'all'
                            ? m.web_includes_spaces_created_later()
                            : m.web_only_the_spaces_checked_below()
                    }
                    controlWidth="14rem"
                >
                    <Select
                        selectedKey={value.spaceAccess}
                        isDisabled={disabled}
                        onSelectionChange={(key: unknown) =>
                            change({ ...value, spaceAccess: key === 'selected' ? 'selected' : 'all', spaceIds: [] })
                        }
                        items={[
                            {
                                id: 'all',
                                get name() {
                                    return m.web_all_spaces();
                                },
                            },
                            {
                                id: 'selected',
                                get name() {
                                    return m.web_selected_spaces();
                                },
                            },
                        ]}
                    >
                        {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                    </Select>
                </SettingsLayout.Row>
            )}
            {value.role !== 'admin' && value.spaceAccess === 'selected' && (
                <SettingsLayout.Block className={styles.form}>
                    {spaces.map(space => (
                        <Checkbox
                            key={space.id}
                            isDisabled={disabled}
                            isSelected={value.spaceIds?.includes(space.id) ?? false}
                            onChange={checked =>
                                change({
                                    ...value,
                                    spaceIds: checked
                                        ? [...(value.spaceIds ?? []), space.id]
                                        : value.spaceIds?.filter(id => id !== space.id),
                                })
                            }
                        >
                            {space.name}
                        </Checkbox>
                    ))}
                    {!spaces.length && <Text color="secondary">{m.web_this_organization_has_no_spaces_yet()}</Text>}
                </SettingsLayout.Block>
            )}
        </>
    );
}
export function People({
    teamId,
    spaces,
    session,
    unavailable,
    headerAction,
}: {
    teamId: string;
    spaces: BackendSpace[];
    session: Session;
    unavailable: () => void;
    headerAction?: HTMLElement | null;
}) {
    const [data, setData] = useState<{
        users: BackendUser[];
        memberships: BackendMembership[];
        invitations: BackendInvitation[];
    }>();
    const [scope, setScope] = useState<Scope>(defaults);
    const [editing, setEditing] = useState<string>();
    const [issuing, setIssuing] = useState(false);
    const [link, setLink] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const epoch = useRef(0);
    const lock = useRef(false);
    async function load() {
        const generation = ++epoch.current;
        setData(undefined);
        const [people, invitations] = await Promise.all([
            auth<{ users: BackendUser[]; memberships: BackendMembership[] }>(
                `members?teamId=${encodeURIComponent(teamId)}`
            ),
            auth<BackendInvitation[]>(`invitations?teamId=${encodeURIComponent(teamId)}`),
        ]);
        if (generation === epoch.current) setData({ ...people, invitations });
    }
    useEffect(() => {
        void load().catch(() => setError(m.web_couldn_t_load_the_people_of_this_organization()));
        return () => {
            ++epoch.current;
        };
    }, [teamId]);
    async function run(action: () => Promise<void>) {
        if (lock.current) return;
        lock.current = true;
        setPending(true);
        setError('');
        const generation = epoch.current;
        try {
            await action();
            if (generation !== epoch.current) return;
            setEditing(undefined);
            setIssuing(false);
            await load();
        } catch {
            if (generation !== epoch.current) return;
            setData(undefined);
            setLink('');
            setError(m.web_couldn_t_update_people_refresh_to_check_your_access());
        } finally {
            lock.current = false;
            setPending(false);
        }
    }
    const membership = { ...scope, spaceIds: scope.spaceAccess === 'all' ? [] : (scope.spaceIds ?? []) };
    const editingName = data?.users.find(user => user.id === editing)?.name ?? 'member';
    if (error)
        return (
            <div className={styles.state}>
                <Text role="alert" color="danger">
                    {error}
                </Text>
                <div>
                    <Button variant="bordered" size="md" onPress={unavailable}>
                        {m.web_refresh_access()}
                    </Button>
                </div>
            </div>
        );
    if (!data)
        return (
            <Text role="status" color="secondary">
                {m.web_loading_people()}
            </Text>
        );
    const invite = (
        <Button
            color="contrast"
            size="md"
            isDisabled={pending}
            onPress={() => {
                setIssuing(true);
                setEditing(undefined);
                setScope(defaults);
                setLink('');
            }}
        >
            {m.web_invite_person()}
        </Button>
    );
    return (
        <SettingsLayout.Page>
            {headerAction ? createPortal(invite, headerAction) : <div className={styles.end}>{invite}</div>}
            <SettingsLayout.Card>
                <Table aria-label={m.web_organization_people()} size="md" className={styles.peopleTable}>
                    <TableHeader>
                        <TableHead isRowHeader>{m.web_member()}</TableHead>
                        <TableHead>{m.web_role_and_access()}</TableHead>
                        <TableHead aria-label={m.web_actions()} />
                    </TableHeader>
                    <TableBody>
                        {data.memberships.map(member => {
                            const user = data.users.find(item => item.id === member.userId);
                            const name = user?.name ?? member.userId;
                            return (
                                <TableRow key={member.userId} id={member.userId}>
                                    <TableCell>
                                        <UserAvatar
                                            userId={member.userId}
                                            avatar={user?.avatar}
                                            title={name}
                                            description={member.userId === session.userId ? m.web_you() : undefined}
                                        />
                                    </TableCell>
                                    <TableCell>
                                        <Chip tone={member.role === 'admin' ? 'accent' : 'neutral'}>
                                            {scopeSummary(member)}
                                        </Chip>
                                    </TableCell>
                                    <TableCell>
                                        <Button
                                            variant="bordered"
                                            size="md"
                                            isDisabled={pending}
                                            onPress={() => {
                                                setEditing(member.userId);
                                                setScope(member);
                                                setIssuing(false);
                                                setLink('');
                                            }}
                                        >
                                            {m.web_manage()}
                                        </Button>
                                    </TableCell>
                                </TableRow>
                            );
                        })}
                    </TableBody>
                </Table>
            </SettingsLayout.Card>
            {(issuing || editing) && (
                <SettingsLayout.Section
                    title={issuing ? m.web_invite_a_person() : m.web_manage_person({ name: editingName })}
                    description={
                        issuing
                            ? m.web_the_link_works_once_for_24_hours_share_it_privately_with_the_person_you_invite()
                            : undefined
                    }
                >
                    <form
                        onSubmit={event => {
                            event.preventDefault();
                            void run(async () => {
                                if (issuing) {
                                    const result = await auth<BackendInvitation & { token: string }>(
                                        'invitations',
                                        { teamId, ...membership },
                                        session.csrf
                                    );
                                    setLink(`${window.location.origin}/#invite=${encodeURIComponent(result.token)}`);
                                } else await auth('members', { teamId, userId: editing, membership }, session.csrf);
                            });
                        }}
                    >
                        <SettingsLayout.Card divided>
                            <ScopeFields value={scope} change={setScope} spaces={spaces} disabled={pending} />
                            {editing && (
                                <SettingsLayout.Row
                                    title={m.web_remove_from_organization()}
                                    description={m.web_ends_their_access_here_their_account_and_history_stay()}
                                >
                                    <ConfirmButton
                                        variant="bordered"
                                        size="md"
                                        confirmVariant="filled"
                                        confirmColor="danger"
                                        confirmLabel="Confirm removal"
                                        isDisabled={pending}
                                        onConfirm={() =>
                                            run(async () => {
                                                await auth(
                                                    'members',
                                                    { teamId, userId: editing, membership: null },
                                                    session.csrf
                                                );
                                            })
                                        }
                                    >
                                        {m.web_remove_member()}
                                    </ConfirmButton>
                                </SettingsLayout.Row>
                            )}
                            <SettingsLayout.Block className={styles.actions}>
                                <Button type="submit" color="primary" isPending={pending}>
                                    {issuing ? m.web_create_invitation_link() : m.web_save_access()}
                                </Button>
                                <Button
                                    isDisabled={pending}
                                    onPress={() => {
                                        setEditing(undefined);
                                        setIssuing(false);
                                    }}
                                >
                                    {m.web_cancel()}
                                </Button>
                            </SettingsLayout.Block>
                        </SettingsLayout.Card>
                    </form>
                </SettingsLayout.Section>
            )}
            {link && (
                <SettingsLayout.Section
                    title={m.web_invitation_link()}
                    description={m.web_copy_it_now_the_link_is_not_shown_again_it_works_once_for_24_hours()}
                >
                    <SettingsLayout.Card>
                        <SettingsLayout.Block className={styles.form}>
                            <Text variant="code" className={styles.link}>
                                {link}
                            </Text>
                            <div className={styles.actions}>
                                <CopyButton value={link} variant="bordered" size="md">
                                    {m.web_copy_link()}
                                </CopyButton>
                                <Button variant="bordered" size="md" onPress={() => setLink('')}>
                                    {m.web_done()}
                                </Button>
                            </div>
                        </SettingsLayout.Block>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
            <SettingsLayout.Section title={m.web_invitations()}>
                <SettingsLayout.Card>
                    <div className={styles.list}>
                        <GridList
                            aria-label={m.web_invitations()}
                            keyboardNavigationBehavior="tab"
                            renderEmptyState={() => m.web_no_invitations()}
                        >
                            {data.invitations.map(invite => (
                                <GridListItem
                                    key={invite.id}
                                    id={invite.id}
                                    textValue={invite.id}
                                    text={scopeSummary(invite)}
                                    stacked
                                    description={m.web_invitation_state({
                                        state: INVITATION_STATES[invite.state],
                                        expiry:
                                            invite.state === 'pending'
                                                ? m.web_expiry_suffix({ time: formatTime(invite.expiresAt) })
                                                : '',
                                    })}
                                    endAffix={
                                        invite.state === 'pending' ? (
                                            <Button
                                                variant="bordered"
                                                size="md"
                                                isDisabled={pending}
                                                onPress={() =>
                                                    void run(async () => {
                                                        setLink('');
                                                        await auth(
                                                            'invitations/revoke',
                                                            { teamId, id: invite.id },
                                                            session.csrf
                                                        );
                                                    })
                                                }
                                            >
                                                {m.web_revoke()}
                                            </Button>
                                        ) : undefined
                                    }
                                />
                            ))}
                        </GridList>
                    </div>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
}
