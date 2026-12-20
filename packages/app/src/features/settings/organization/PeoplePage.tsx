import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clowdy/components/Table';
import { Text } from '@clowdy/components/Text';
import { formatDateTime } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useRootStore } from '../../../stores';
import { UserAvatar } from '../../backends/UserAvatar';
import styles from './Organization.module.css';
import { useOrganizationDirectory } from './useDirectory';

import type { BackendInvitation, BackendMembership, BackendSpace, BackendUser } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';

type Scope = { role: 'admin' | 'member'; spaceAccess: 'all' | 'selected'; spaceIds?: string[] };
const DEFAULT_SCOPE: Scope = { role: 'member', spaceAccess: 'all' };
const formatTime = (at: number) => formatDateTime(at, { dateStyle: 'medium', timeStyle: 'short' });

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

function ScopeFields({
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
                    aria-label={m.web_role()}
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
                        aria-label={m.web_space_access()}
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
                <SettingsLayout.Block className={styles.stack}>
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

export function PeopleTeamContent({
    webAuth,
    teamId,
    spaces,
    headerTarget,
    onUnavailable,
}: {
    webAuth: WebAuthBridge;
    teamId: string;
    spaces: BackendSpace[];
    headerTarget: HTMLElement | null;
    onUnavailable: () => void;
}) {
    const [data, setData] = useState<{
        users: BackendUser[];
        memberships: BackendMembership[];
        invitations: BackendInvitation[];
    }>();
    const [scope, setScope] = useState<Scope>(DEFAULT_SCOPE);
    const [inviteEmail, setInviteEmail] = useState('');
    const [editing, setEditing] = useState<string>();
    const [issuing, setIssuing] = useState(false);
    const [link, setLink] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [formError, setFormError] = useState('');
    const epoch = useRef(0);
    const lock = useRef(false);

    async function load(generation: number) {
        setData(undefined);
        const [people, invitations] = await Promise.all([
            webAuth.request<{ users: BackendUser[]; memberships: BackendMembership[] }>(
                `members?teamId=${encodeURIComponent(teamId)}`
            ),
            webAuth.request<BackendInvitation[]>(`invitations?teamId=${encodeURIComponent(teamId)}`),
        ]);
        if (generation === epoch.current) setData({ ...people, invitations });
    }

    useEffect(() => {
        const generation = ++epoch.current;
        setEditing(undefined);
        setIssuing(false);
        setInviteEmail('');
        setLink('');
        setError('');
        setFormError('');
        void load(generation).catch(cause => {
            if (generation !== epoch.current) return;
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            setError(m.web_couldn_t_load_the_people_of_this_organization());
        });
        return () => {
            ++epoch.current;
        };
    }, [webAuth, teamId]);

    async function run(action: () => Promise<void>, opts?: { inlineForm?: boolean }) {
        if (lock.current) return;
        lock.current = true;
        setPending(true);
        if (opts?.inlineForm) setFormError('');
        else setError('');
        const generation = epoch.current;
        try {
            await action();
            if (generation !== epoch.current) return;
            setEditing(undefined);
            setIssuing(false);
            setInviteEmail('');
            await load(generation);
        } catch (cause) {
            if (generation !== epoch.current) return;
            if (webAuth.statusOfError?.(cause) === 401) {
                webAuth.onAccountChange();
                setData(undefined);
                setLink('');
                setError(m.web_couldn_t_update_people_refresh_to_check_your_access());
                return;
            }
            if (opts?.inlineForm) {
                setFormError(
                    cause instanceof Error ? cause.message : m.web_couldn_t_update_people_refresh_to_check_your_access()
                );
                return;
            }
            setData(undefined);
            setLink('');
            setError(m.web_couldn_t_update_people_refresh_to_check_your_access());
        } finally {
            lock.current = false;
            if (generation === epoch.current) setPending(false);
        }
    }

    const membership = { ...scope, spaceIds: scope.spaceAccess === 'all' ? [] : (scope.spaceIds ?? []) };
    const editingName = data?.users.find(user => user.id === editing)?.name ?? 'member';

    if (error) {
        return (
            <div className={styles.state}>
                <Text role="alert" color="danger">
                    {error}
                </Text>
                <Button variant="bordered" size="sm" onPress={onUnavailable}>
                    {m.web_refresh_access()}
                </Button>
            </div>
        );
    }

    if (!data) {
        return (
            <Text role="status" color="secondary">
                {m.web_loading_people()}
            </Text>
        );
    }

    const inviteButton = (
        <Button
            color="contrast"
            size="sm"
            isDisabled={pending}
            onPress={() => {
                setIssuing(true);
                setEditing(undefined);
                setScope(DEFAULT_SCOPE);
                setInviteEmail('');
                setFormError('');
                setLink('');
            }}
        >
            {m.web_invite_person()}
        </Button>
    );

    return (
        <>
            {headerTarget ? createPortal(inviteButton, headerTarget) : <div>{inviteButton}</div>}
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
                                        <div className={styles.inlineActions}>
                                            <UserAvatar userId={member.userId} avatar={user?.avatar} size="sm" />
                                            <div className={styles.memberIdentity}>
                                                <Text weight="medium">{name}</Text>
                                                {member.userId === webAuth.session.userId && (
                                                    <Text variant="xs" color="secondary">
                                                        {m.web_you()}
                                                    </Text>
                                                )}
                                            </div>
                                        </div>
                                    </TableCell>
                                    <TableCell>
                                        <Chip tone={member.role === 'admin' ? 'accent' : 'neutral'}>
                                            {scopeSummary(member)}
                                        </Chip>
                                    </TableCell>
                                    <TableCell>
                                        <Button
                                            variant="bordered"
                                            size="sm"
                                            isDisabled={pending}
                                            onPress={() => {
                                                setEditing(member.userId);
                                                setScope(member);
                                                setIssuing(false);
                                                setFormError('');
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
                            ? inviteEmail.trim()
                                ? 'Sends an invitation to their sidebar card and generates a one-time link'
                                : m.web_the_link_works_once_for_24_hours_share_it_privately_with_the_person_you_invite()
                            : undefined
                    }
                >
                    <form
                        onSubmit={event => {
                            event.preventDefault();
                            void run(
                                async () => {
                                    if (issuing) {
                                        const trimmedEmail = inviteEmail.trim();
                                        const result = await webAuth.request<BackendInvitation & { token: string }>(
                                            'invitations',
                                            { teamId, ...membership, ...(trimmedEmail ? { email: trimmedEmail } : {}) }
                                        );
                                        setLink(
                                            `${window.location.origin}/#invite=${encodeURIComponent(result.token)}`
                                        );
                                    } else {
                                        await webAuth.request('members', { teamId, userId: editing, membership });
                                    }
                                },
                                { inlineForm: true }
                            );
                        }}
                    >
                        <SettingsLayout.Card divided>
                            {formError && (
                                <SettingsLayout.Block>
                                    <Text role="alert" color="danger">
                                        {formError}
                                    </Text>
                                </SettingsLayout.Block>
                            )}
                            {issuing && (
                                <SettingsLayout.Row
                                    title="Email"
                                    description="Optional — delivers this invitation directly in their Clowdy sidebar"
                                    controlWidth="16rem"
                                >
                                    <Input
                                        type="email"
                                        aria-label="Invitee email"
                                        placeholder="name@example.com"
                                        value={inviteEmail}
                                        onChange={setInviteEmail}
                                        maxLength={254}
                                        isDisabled={pending}
                                    />
                                </SettingsLayout.Row>
                            )}
                            <ScopeFields value={scope} change={setScope} spaces={spaces} disabled={pending} />
                            {editing && (
                                <SettingsLayout.Row
                                    title={m.web_remove_from_organization()}
                                    description={m.web_ends_their_access_here_their_account_and_history_stay()}
                                >
                                    <ConfirmButton
                                        variant="bordered"
                                        size="sm"
                                        confirmVariant="filled"
                                        confirmColor="danger"
                                        confirmLabel="Confirm removal"
                                        isDisabled={pending}
                                        onConfirm={() =>
                                            run(async () => {
                                                await webAuth.request('members', {
                                                    teamId,
                                                    userId: editing,
                                                    membership: null,
                                                });
                                            })
                                        }
                                    >
                                        {m.web_remove_member()}
                                    </ConfirmButton>
                                </SettingsLayout.Row>
                            )}
                            <SettingsLayout.Block className={styles.inlineActions}>
                                <Button type="submit" color="primary" isPending={pending}>
                                    {issuing ? m.web_create_invitation_link() : m.web_save_access()}
                                </Button>
                                <Button
                                    isDisabled={pending}
                                    onPress={() => {
                                        setEditing(undefined);
                                        setIssuing(false);
                                        setInviteEmail('');
                                        setFormError('');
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
                        <SettingsLayout.Block className={styles.stack}>
                            <Text variant="code" className={styles.codeValue}>
                                {link}
                            </Text>
                            <div className={styles.inlineActions}>
                                <CopyButton value={link} variant="bordered" size="sm">
                                    {m.web_copy_link()}
                                </CopyButton>
                                <Button variant="bordered" size="sm" onPress={() => setLink('')}>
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
                                    textValue={invite.inviteeEmail ?? invite.id}
                                    text={
                                        invite.inviteeEmail
                                            ? `${invite.inviteeEmail} — ${scopeSummary(invite)}`
                                            : scopeSummary(invite)
                                    }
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
                                                size="sm"
                                                isDisabled={pending}
                                                onPress={() =>
                                                    void run(async () => {
                                                        setLink('');
                                                        await webAuth.request('invitations/revoke', {
                                                            teamId,
                                                            id: invite.id,
                                                        });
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
        </>
    );
}

/** Settings > People: member permissions and invitation links for the active Organization. */
export const PeoplePage = observer(function PeoplePage({ headerTarget }: { headerTarget: HTMLElement | null }) {
    const root = useRootStore();
    const webAuth = root.webAuth;
    const { data, organization, error, reload } = useOrganizationDirectory(webAuth);

    if (!webAuth) return null;

    if (!data) {
        return (
            <SettingsLayout.Page>
                {error ? (
                    <div className={styles.state}>
                        <Text role="alert" color="danger">
                            {error}
                        </Text>
                        <Button variant="bordered" size="sm" onPress={() => reload()}>
                            {m.web_try_again()}
                        </Button>
                    </div>
                ) : (
                    <Text role="status" color="secondary">
                        {m.web_loading_your_organizations()}
                    </Text>
                )}
            </SettingsLayout.Page>
        );
    }

    if (!organization) {
        return (
            <SettingsLayout.Page>
                <SettingsLayout.EmptyCard label={m.web_no_organizations_yet()} />
            </SettingsLayout.Page>
        );
    }

    const spaces = data.spaces.filter(space => space.teamId === organization.id);

    return (
        <SettingsLayout.Page>
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
            {data.organizations.length > 1 && (
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title={m.web_organization_label({ name: organization.name })}
                        controlWidth="16rem"
                    >
                        <Select
                            aria-label={m.web_organization_label({ name: organization.name })}
                            selectedKey={organization.id}
                            items={data.organizations}
                            onSelectionChange={(key: unknown) => {
                                if (typeof key === 'string') root.ui.setSettingsOrganization(key);
                            }}
                        >
                            {item => (
                                <ListBoxItem id={item.id} textValue={item.name}>
                                    {item.name}
                                </ListBoxItem>
                            )}
                        </Select>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            )}
            {organization.role !== 'admin' ? (
                <SettingsLayout.EmptyCard label={m.web_only_organization_administrators_can_manage_people()} />
            ) : (
                <PeopleTeamContent
                    webAuth={webAuth}
                    teamId={organization.id}
                    spaces={spaces}
                    headerTarget={headerTarget}
                    onUnavailable={() => reload(true)}
                />
            )}
        </SettingsLayout.Page>
    );
});
