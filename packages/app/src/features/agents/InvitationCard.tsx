import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { useRootStore } from '../../stores';
import styles from './InvitationCard.module.css';

import type { BackendInvitation } from '@clowdy/protocol';

function roleScope(invite: BackendInvitation): string {
    if (invite.role === 'admin') return m.web_administrator();
    if (invite.spaceAccess === 'all') return m.web_member_all_spaces();
    return m.web_member_spaces({ count: invite.spaceIds?.length ?? 0 });
}

/**
 * Calm card at the foot of the sidebar surfacing pending Organization invitations targeted at this account,
 * matching the StarCard plate pattern so teammates never miss an invitation.
 */
export const InvitationCard = observer(function InvitationCard({ hidden = false }: { hidden?: boolean }) {
    const root = useRootStore();
    const [busy, setBusy] = useState<'accept' | 'decline' | null>(null);
    // Keep an invitation action pending if an update temporarily takes its place in the Chats list.
    const invite = hidden ? undefined : root.pendingInvitations[0];

    if (!invite) return null;

    const orgName = invite.organization?.name ?? 'Organization';

    const accept = async () => {
        if (busy) return;
        setBusy('accept');
        try {
            await root.acceptInvitation(invite);
            toast.success({ message: `Joined ${orgName}` });
        } catch (error) {
            toast.error({ message: error instanceof Error ? error.message : 'Could not join this Organization' });
        } finally {
            setBusy(null);
        }
    };

    const decline = async () => {
        if (busy) return;
        setBusy('decline');
        try {
            await root.declineInvitation(invite);
        } catch (error) {
            toast.error({ message: error instanceof Error ? error.message : 'Could not decline this invitation' });
        } finally {
            setBusy(null);
        }
    };

    return (
        <section className={styles.card} aria-label={`Invitation to ${orgName}`}>
            <div className={styles.header}>
                <Text variant="sm" weight="medium">
                    {`You're invited to ${orgName}`}
                </Text>
                <Button
                    variant="filling"
                    size="xs"
                    iconOnly
                    isDisabled={busy !== null}
                    aria-label={`Decline invitation to ${orgName}`}
                    onPress={() => void decline()}
                >
                    <Close />
                </Button>
            </div>
            <div className={styles.meta}>
                <Chip size="xs" tone="accent">
                    {roleScope(invite)}
                </Chip>
                {root.pendingInvitations.length > 1 && (
                    <Text variant="xs" color="secondary">
                        {`+${root.pendingInvitations.length - 1} more`}
                    </Text>
                )}
            </div>
            <Button
                variant="filled"
                color="contrast"
                size="sm"
                className={styles.join}
                isPending={busy === 'accept'}
                isDisabled={busy === 'decline'}
                onPress={() => void accept()}
            >
                Join Organization
            </Button>
        </section>
    );
});
