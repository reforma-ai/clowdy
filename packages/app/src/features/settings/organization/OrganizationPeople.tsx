import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { formatDateTime } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Mail } from '@clowdy/icons/14';
import { useCallback, useEffect, useRef, useState } from 'react';

import { UserAvatar } from '../../backends/UserAvatar';
import { openInviteDialog, openManageMemberDialog } from './memberDialogs';
import styles from './Organization.module.css';

import type { BackendInvitation, BackendMembership, BackendSpace, BackendUser } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';

interface People {
    users: BackendUser[];
    memberships: BackendMembership[];
    invitations: BackendInvitation[];
}

function scopeSummary({ role, spaceAccess, spaceIds }: Pick<BackendMembership, 'role' | 'spaceAccess' | 'spaceIds'>) {
    if (role === 'admin') return m.web_administrator();
    if (spaceAccess === 'all') return m.web_member_all_spaces();
    return m.web_member_spaces({ count: spaceIds?.length ?? 0 });
}

/** The members of an organization and the invitations nobody has used yet, for its administrator. Mount it with a `key` of the organization. */
export function OrganizationPeople({
    webAuth,
    teamId,
    spaces,
    onAccessChange,
}: {
    webAuth: WebAuthBridge;
    teamId: string;
    spaces: readonly BackendSpace[];
    /** The user's own rights may have changed: what they administer has to be read again. */
    onAccessChange: () => void;
}) {
    const [data, setData] = useState<People>();
    const [error, setError] = useState('');
    const [revoking, setRevoking] = useState<string>();
    const epoch = useRef(0);

    // What is shown stays until the next answer, so a change does not empty the page.
    const load = useCallback(async () => {
        const generation = ++epoch.current;
        setError('');
        try {
            const query = `teamId=${encodeURIComponent(teamId)}`;
            const [people, invitations] = await Promise.all([
                webAuth.request<Omit<People, 'invitations'>>(`members?${query}`),
                webAuth.request<BackendInvitation[]>(`invitations?${query}`),
            ]);
            if (generation === epoch.current) setData({ ...people, invitations });
        } catch (cause) {
            if (generation !== epoch.current) return;
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            setData(undefined);
            setError(m.web_couldn_t_load_the_people_of_this_organization());
        }
    }, [webAuth, teamId]);

    useEffect(() => {
        void load();
        return () => {
            ++epoch.current;
        };
    }, [load]);

    const revoke = async (id: string) => {
        setRevoking(id);
        try {
            await webAuth.request('invitations/revoke', { teamId, id });
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            toast.error({ message: m.web_couldn_t_update_people_refresh_to_check_your_access() });
        }
        await load();
        setRevoking(undefined);
    };

    const pendingInvitations = data?.invitations.filter(invitation => invitation.state === 'pending') ?? [];

    return (
        <div className={styles.people}>
            <SettingsLayout.Section title={m.web_people()}>
                {error ? (
                    <SettingsLayout.EmptyCard
                        label={
                            <Text role="alert" color="danger">
                                {error}
                            </Text>
                        }
                        action={
                            <Button
                                variant="bordered"
                                size="sm"
                                onPress={() => {
                                    void load();
                                    onAccessChange();
                                }}
                            >
                                {m.web_refresh_access()}
                            </Button>
                        }
                    />
                ) : data ? (
                    <SettingsLayout.Card as="ul" aria-label={m.web_organization_people()}>
                        {data.memberships.map(member => {
                            const user = data.users.find(item => item.id === member.userId);
                            const name = user?.name ?? member.userId;
                            const isYou = member.userId === webAuth.session.userId;
                            return (
                                <SettingsLayout.Row
                                    key={member.userId}
                                    as="li"
                                    icon={<UserAvatar userId={member.userId} avatar={user?.avatar} size="sm" />}
                                    title={
                                        <span className={styles.name}>
                                            {name}
                                            {isYou && (
                                                <Chip size="xs" shape="pill">
                                                    {m.web_you()}
                                                </Chip>
                                            )}
                                        </span>
                                    }
                                    description={
                                        <span className={styles.details}>
                                            {user?.email && (
                                                <Text variant="sm" color="secondary" wrap="anywhere">
                                                    {user.email}
                                                </Text>
                                            )}
                                            <span>{scopeSummary(member)}</span>
                                        </span>
                                    }
                                >
                                    <Button
                                        variant="bordered"
                                        size="sm"
                                        aria-label={m.web_manage_person({ name })}
                                        onPress={() =>
                                            openManageMemberDialog({
                                                webAuth,
                                                teamId,
                                                spaces,
                                                member,
                                                name,
                                                onSaved: () => {
                                                    void load();
                                                    if (isYou) onAccessChange();
                                                },
                                            })
                                        }
                                    >
                                        {m.web_manage()}
                                    </Button>
                                </SettingsLayout.Row>
                            );
                        })}
                    </SettingsLayout.Card>
                ) : (
                    <Text role="status" color="secondary">
                        {m.web_loading_people()}
                    </Text>
                )}
            </SettingsLayout.Section>
            {pendingInvitations.length > 0 && (
                <SettingsLayout.Section title={m.web_invitations()}>
                    <SettingsLayout.Card as="ul" aria-label={m.web_invitations()} className={styles.invitations}>
                        {pendingInvitations.map(invitation => (
                            <SettingsLayout.Row
                                key={invitation.id}
                                as="li"
                                className={styles.invitation}
                                icon={
                                    <span className={styles.mark}>
                                        <Mail />
                                    </span>
                                }
                                title={
                                    <Text wrap="anywhere">{invitation.inviteeEmail ?? m.web_invitation_link()}</Text>
                                }
                                description={scopeSummary(invitation)}
                            >
                                <div className={styles.expiration}>
                                    <Text variant="sm" color="secondary">
                                        {m.web_expires()}
                                    </Text>
                                    <Text
                                        as="time"
                                        variant="sm"
                                        dateTime={new Date(invitation.expiresAt).toISOString()}
                                    >
                                        {formatDateTime(invitation.expiresAt, {
                                            dateStyle: 'medium',
                                            timeStyle: 'short',
                                        })}
                                    </Text>
                                </div>
                                <Button
                                    variant="bordered"
                                    size="sm"
                                    isPending={revoking === invitation.id}
                                    isDisabled={revoking !== undefined}
                                    aria-label={`${m.web_revoke()} ${invitation.inviteeEmail ?? m.web_invitation_link()}`}
                                    onPress={() => void revoke(invitation.id)}
                                >
                                    {m.web_revoke()}
                                </Button>
                            </SettingsLayout.Row>
                        ))}
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
            {data && (
                <SettingsLayout.ListActions>
                    <Button
                        color="contrast"
                        size="sm"
                        onPress={() => openInviteDialog({ webAuth, teamId, spaces, onSaved: () => void load() })}
                    >
                        {m.web_invite_person()}
                    </Button>
                </SettingsLayout.ListActions>
            )}
        </div>
    );
}
