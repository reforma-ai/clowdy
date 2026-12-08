import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { GridList, GridListItem, ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { useEffect, useRef, useState } from 'react';

import { auth, type Session } from '../auth';
import styles from './Administration.module.css';

import type { BackendInvitation, BackendMembership, BackendSpace, BackendUser } from '@clowdy/protocol';

type Scope = { role: 'admin' | 'member'; spaceAccess: 'all' | 'selected'; spaceIds?: string[] };
const defaults: Scope = { role: 'member', spaceAccess: 'all' };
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
        <Box gap="md">
            <Select
                label="Role"
                selectedKey={value.role}
                isDisabled={disabled}
                onSelectionChange={(key: unknown) =>
                    change(key === 'admin' ? { role: 'admin', spaceAccess: 'all' } : { ...value, role: 'member' })
                }
                items={[
                    { id: 'member', name: 'Member' },
                    { id: 'admin', name: 'Admin' },
                ]}
            >
                {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
            </Select>
            {value.role === 'admin' ? (
                <Text color="secondary">Admins manage people and policy and have access to all Spaces</Text>
            ) : (
                <Select
                    label="Space access"
                    selectedKey={value.spaceAccess}
                    isDisabled={disabled}
                    onSelectionChange={(key: unknown) =>
                        change({ ...value, spaceAccess: key === 'selected' ? 'selected' : 'all', spaceIds: [] })
                    }
                    items={[
                        { id: 'all', name: 'All Spaces, including new Spaces' },
                        { id: 'selected', name: 'Selected Spaces' },
                    ]}
                >
                    {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                </Select>
            )}
            {value.spaceAccess === 'selected' && (
                <Box gap="sm">
                    <Text variant="sm">Permitted Spaces</Text>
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
                    {!spaces.length && <Text color="secondary">No Spaces available</Text>}
                </Box>
            )}
        </Box>
    );
}
export function People({
    teamId,
    spaces,
    session,
    unavailable,
}: {
    teamId: string;
    spaces: BackendSpace[];
    session: Session;
    unavailable: () => void;
}) {
    const [data, setData] = useState<{
        users: BackendUser[];
        memberships: BackendMembership[];
        invitations: BackendInvitation[];
    }>();
    const [scope, setScope] = useState<Scope>(defaults);
    const [editing, setEditing] = useState<string>();
    const [removing, setRemoving] = useState(false);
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
        void load().catch(() => setError('People unavailable'));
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
            setRemoving(false);
            await load();
        } catch {
            if (generation !== epoch.current) return;
            setData(undefined);
            setLink('');
            setError('Couldn’t update people. Refresh to check your access');
        } finally {
            lock.current = false;
            setPending(false);
        }
    }
    const membership = { ...scope, spaceIds: scope.spaceAccess === 'all' ? [] : (scope.spaceIds ?? []) };
    return (
        <Box gap="xl">
            {error && (
                <Box gap="md">
                    <Text role="alert">{error}</Text>
                    <Button onPress={unavailable}>Refresh access</Button>
                </Box>
            )}
            {!data && !error && <Text role="status">Loading people…</Text>}
            {data && (
                <>
                    <Box gap="md">
                        <div className={styles.actions}>
                            <Text variant="heading-5">People</Text>
                            <Button
                                color="primary"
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
                        </div>
                        <GridList aria-label="Organization people" keyboardNavigationBehavior="tab">
                            {data.memberships.map(member => {
                                const user = data.users.find(item => item.id === member.userId);
                                return (
                                    <GridListItem
                                        key={member.userId}
                                        id={member.userId}
                                        textValue={user?.name ?? member.userId}
                                        text={user?.name ?? member.userId}
                                        description={`${member.role === 'admin' ? 'Admin' : 'Member'} — ${member.spaceAccess === 'all' ? 'All Spaces' : `${member.spaceIds?.length ?? 0} selected Spaces`}`}
                                        endAffix={
                                            <Button
                                                variant="filling"
                                                isDisabled={pending}
                                                onPress={() => {
                                                    setEditing(member.userId);
                                                    setScope(member);
                                                    setRemoving(false);
                                                    setIssuing(false);
                                                    setLink('');
                                                }}
                                            >
                                                Manage
                                            </Button>
                                        }
                                    />
                                );
                            })}
                        </GridList>
                    </Box>
                    {(issuing || editing) && (
                        <form
                            className={styles.form}
                            onSubmit={event => {
                                event.preventDefault();
                                void run(async () => {
                                    if (issuing) {
                                        const result = await auth<BackendInvitation & { token: string }>(
                                            'invitations',
                                            { teamId, ...membership },
                                            session.csrf
                                        );
                                        setLink(
                                            `${window.location.origin}/#invite=${encodeURIComponent(result.token)}`
                                        );
                                    } else await auth('members', { teamId, userId: editing, membership }, session.csrf);
                                });
                            }}
                        >
                            <Text variant="heading-5">
                                {issuing
                                    ? 'Invite a person'
                                    : `Manage ${data.users.find(user => user.id === editing)?.name ?? 'member'}`}
                            </Text>
                            <ScopeFields value={scope} change={setScope} spaces={spaces} disabled={pending} />
                            {issuing && (
                                <Text color="secondary">
                                    One person can use this link within 24 hours. Share it privately with the intended
                                    person.
                                </Text>
                            )}
                            <div className={styles.actions}>
                                <Button type="submit" color="primary" isDisabled={pending}>
                                    {issuing ? 'Issue invitation' : 'Save access'}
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
                            </div>
                            {editing && (
                                <>
                                    <Button
                                        color="danger"
                                        variant="ghost"
                                        isDisabled={pending}
                                        onPress={() => setRemoving(true)}
                                    >
                                        Remove member
                                    </Button>
                                    {removing && (
                                        <Box gap="md">
                                            <Text>
                                                Remove this person’s Organization access? Their account and history are
                                                retained.
                                            </Text>
                                            <Button
                                                color="danger"
                                                isDisabled={pending}
                                                onPress={() =>
                                                    void run(async () => {
                                                        await auth(
                                                            'members',
                                                            { teamId, userId: editing, membership: null },
                                                            session.csrf
                                                        );
                                                    })
                                                }
                                            >
                                                Confirm removal
                                            </Button>
                                        </Box>
                                    )}
                                </>
                            )}
                        </form>
                    )}
                    {link && (
                        <Box gap="md">
                            <Text>Invitation ready. This is the only time its link is available.</Text>
                            <Text className={styles.link}>{link}</Text>
                            <Button
                                onPress={() => {
                                    void navigator.clipboard
                                        .writeText(link)
                                        .catch(() => setError('Couldn’t copy the link. Select and copy it above'));
                                }}
                            >
                                Copy invitation link
                            </Button>
                            <Button variant="filling" onPress={() => setLink('')}>
                                Dismiss link
                            </Button>
                        </Box>
                    )}
                    <Box gap="md">
                        <Text variant="heading-5">Invitations</Text>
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
                                    text={`${invite.role === 'admin' ? 'Admin' : 'Member'} invitation`}
                                    description={`${invite.state} — ${invite.spaceAccess === 'all' ? 'All Spaces' : `${invite.spaceIds?.length ?? 0} selected Spaces`} — expires ${new Date(invite.expiresAt).toLocaleString()}`}
                                    endAffix={
                                        invite.state === 'pending' ? (
                                            <Button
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
                    </Box>
                </>
            )}
        </Box>
    );
}
