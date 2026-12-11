import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { CopyButton } from '@clowdy/components/CopyButton';
import { GridList, GridListItem, ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clowdy/components/Table';
import { Text } from '@clowdy/components/Text';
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
    if (role === 'admin') return 'Administrator';
    if (spaceAccess === 'all') return 'Member, all Spaces';
    const count = spaceIds?.length ?? 0;
    return `Member, ${count === 0 ? 'no Spaces' : count === 1 ? '1 Space' : `${count} Spaces`}`;
}

const INVITATION_STATES: Record<BackendInvitation['state'], string> = {
    pending: 'Pending',
    accepted: 'Accepted',
    revoked: 'Revoked',
    expired: 'Expired',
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
                title="Role"
                description={
                    value.role === 'admin'
                        ? 'Manages people and policy, with access to every Space'
                        : 'Works in the Spaces you choose'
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
                        { id: 'member', name: 'Member' },
                        { id: 'admin', name: 'Administrator' },
                    ]}
                >
                    {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                </Select>
            </SettingsLayout.Row>
            {value.role !== 'admin' && (
                <SettingsLayout.Row
                    title="Space access"
                    description={
                        value.spaceAccess === 'all' ? 'Includes Spaces created later' : 'Only the Spaces checked below'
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
                            { id: 'all', name: 'All Spaces' },
                            { id: 'selected', name: 'Selected Spaces' },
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
                    {!spaces.length && <Text color="secondary">This Organization has no Spaces yet</Text>}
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
        void load().catch(() => setError('Couldn’t load the people of this Organization'));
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
            setError('Couldn’t update people. Refresh to check your access.');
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
                        Refresh access
                    </Button>
                </div>
            </div>
        );
    if (!data)
        return (
            <Text role="status" color="secondary">
                Loading people…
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
            Invite person
        </Button>
    );
    return (
        <SettingsLayout.Page>
            {headerAction ? createPortal(invite, headerAction) : <div className={styles.end}>{invite}</div>}
            <SettingsLayout.Card>
                <Table aria-label="Organization people" size="md" className={styles.peopleTable}>
                    <TableHeader>
                        <TableHead isRowHeader>Member</TableHead>
                        <TableHead>Role and access</TableHead>
                        <TableHead aria-label="Actions" />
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
                                            description={member.userId === session.userId ? 'You' : undefined}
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
                                            Manage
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
                    title={issuing ? 'Invite a person' : `Manage ${editingName}`}
                    description={
                        issuing
                            ? 'The link works once, for 24 hours. Share it privately with the person you invite.'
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
                                    title="Remove from Organization"
                                    description="Ends their access here. Their account and history stay."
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
                                        Remove member
                                    </ConfirmButton>
                                </SettingsLayout.Row>
                            )}
                            <SettingsLayout.Block className={styles.actions}>
                                <Button type="submit" color="primary" isPending={pending}>
                                    {issuing ? 'Create invitation link' : 'Save access'}
                                </Button>
                                <Button
                                    isDisabled={pending}
                                    onPress={() => {
                                        setEditing(undefined);
                                        setIssuing(false);
                                    }}
                                >
                                    Cancel
                                </Button>
                            </SettingsLayout.Block>
                        </SettingsLayout.Card>
                    </form>
                </SettingsLayout.Section>
            )}
            {link && (
                <SettingsLayout.Section
                    title="Invitation link"
                    description="Copy it now: the link is not shown again. It works once, for 24 hours."
                >
                    <SettingsLayout.Card>
                        <SettingsLayout.Block className={styles.form}>
                            <Text variant="code" className={styles.link}>
                                {link}
                            </Text>
                            <div className={styles.actions}>
                                <CopyButton value={link} variant="bordered" size="md">
                                    Copy link
                                </CopyButton>
                                <Button variant="bordered" size="md" onPress={() => setLink('')}>
                                    Done
                                </Button>
                            </div>
                        </SettingsLayout.Block>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
            <SettingsLayout.Section title="Invitations">
                <SettingsLayout.Card>
                    <div className={styles.list}>
                        <GridList
                            aria-label="Invitations"
                            keyboardNavigationBehavior="tab"
                            renderEmptyState={() => 'No invitations'}
                        >
                            {data.invitations.map(invite => (
                                <GridListItem
                                    key={invite.id}
                                    id={invite.id}
                                    textValue={invite.id}
                                    text={scopeSummary(invite)}
                                    stacked
                                    description={`${INVITATION_STATES[invite.state]}${invite.state === 'pending' ? `, expires ${formatTime(invite.expiresAt)}` : ''}`}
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
                                                Revoke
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
