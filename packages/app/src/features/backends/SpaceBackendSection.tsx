import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { CLOUD_BACKEND_NAME } from '../../bridge/backends';
import { reasonOf } from '../remote/remoteActions';
import { adminTeamsForConnection, discardSpace, linkProjectToBackend, prepareRemoteSpace } from './backendActions';
import { type Backends, backends } from './backendsStore';
import { connectionName, isConnected } from './backendsView';
import { openCloudSignInDialog } from './RemoteControlDialogs';

import type { BackendTeam } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';

function isLoopbackUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
    } catch {
        return false;
    }
}

/** Where the Space of `projectId` lives: on a backend that answers, on one that does not now, or nowhere yet. */
export function spaceSyncStatus(store: Backends, projectId: string) {
    const rawLink = store.linkOf(projectId);
    const rawMember = rawLink ? store.worker.memberships.find(item => item.backendId === rawLink.backendId) : undefined;
    // Treat leftover links from the retired local backend (or orphaned loopback memberships) as unlinked so users can connect them to Cloud.
    const isOrphanedLocal =
        rawLink !== undefined &&
        (rawLink.backendId === 'local' ||
            (!store.connectionOfBackend(rawLink.backendId) && rawMember !== undefined && isLoopbackUrl(rawMember.url)));
    const link = isOrphanedLocal ? undefined : rawLink;
    const connection = link && store.connectionOfBackend(link.backendId);
    const active = store.activeRemote;
    const isSyncedRemote = Boolean(connection && isConnected(connection));
    const isRemoteOffline = Boolean(link && !isSyncedRemote);
    const isAccountMismatch = Boolean(
        isRemoteOffline && active && isConnected(active) && active.backendId !== link?.backendId
    );
    const target = connection ?? active;
    const needsSignIn =
        isRemoteOffline &&
        !isAccountMismatch &&
        (!target || target.status === 'signedOut' || target.status === 'unauthorized');

    return {
        link,
        connection,
        isSyncedRemote,
        isRemoteOffline,
        isAccountMismatch,
        needsSignIn,
        targetName: target ? connectionName(target) : CLOUD_BACKEND_NAME,
    };
}

/** Why a Space does not sync with its backend, with the way back. Nothing while it syncs: there is nothing to do about it. */
export const SpaceSyncRow = observer(function SpaceSyncRow({
    projectId,
    projectName,
    onConnected,
}: {
    projectId: string;
    projectName: string;
    onConnected: () => void;
}) {
    const [retrying, setRetrying] = useState(false);
    const [connecting, setConnecting] = useState(false);
    const mountedRef = useRef(true);
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);
    const { link, connection, isSyncedRemote, isAccountMismatch, needsSignIn, targetName } = spaceSyncStatus(
        backends,
        projectId
    );
    const active = backends.activeRemote;
    const canConnect =
        !needsSignIn && !isAccountMismatch && (!link || !connection) && Boolean(active && isConnected(active));

    if (!backends.available || isSyncedRemote) return null;

    const signInHint = m.desktop_connections_sign_in_to_access_synced_space({ v0: targetName });
    const localSpaceHint = m.desktop_space_only_here_description();
    const canSignIn = needsSignIn || (!link && !backends.hasSignedInAccount);
    const canRetry = connection?.status === 'unreachable' && !connection.ssh;

    const describe = () => {
        if (!link && backends.workerStatus === 'ready') return localSpaceHint;

        if (needsSignIn) return signInHint;

        return isAccountMismatch
            ? m.desktop_connections_synced_to_another_account()
            : m.desktop_connections_backend_unavailable();
    };

    const retry = async () => {
        if (!connection || retrying) return;

        setRetrying(true);

        try {
            await backends.bridge?.retry(connection.id);
            await backends.refresh();
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setRetrying(false);
        }
    };

    const connectToTeam = async (connection: BackendConnection, teamId?: string) => {
        const current = spaceSyncStatus(backends, projectId);
        const currentActive = backends.activeRemote;
        if (
            current.isSyncedRemote ||
            current.needsSignIn ||
            current.isAccountMismatch ||
            (current.link && current.connection) ||
            !currentActive ||
            !isConnected(currentActive) ||
            currentActive.id !== connection.id ||
            currentActive.backendId !== connection.backendId ||
            currentActive.user?.id !== connection.user?.id
        ) {
            throw new Error(m.desktop_connections_backend_unavailable());
        }
        const prepared = await prepareRemoteSpace(backends, currentActive, projectName, teamId);
        const result = await linkProjectToBackend(backends, projectId, {
            connection: currentActive,
            space: { id: prepared.spaceId },
        });

        if (!result.ok) {
            await discardSpace(backends, prepared);
            throw new Error(result.message);
        }
        onConnected();
    };

    const connect = async () => {
        if (!active || !isConnected(active) || connecting) return;

        setConnecting(true);

        try {
            const adminTeams = await adminTeamsForConnection(backends, active);
            if (!mountedRef.current) return;
            if (adminTeams.length > 1) {
                setConnecting(false);
                openFormDialog({
                    width: 420,
                    component: (
                        <ConnectSpaceOrganizationDialog
                            projectName={projectName}
                            teams={adminTeams}
                            onConfirm={teamId => connectToTeam(active, teamId)}
                        />
                    ),
                });
                return;
            }
            await connectToTeam(active, adminTeams[0]?.id);
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            if (mountedRef.current) setConnecting(false);
        }
    };

    return (
        <SettingsLayout.Row title={m.desktop_connections_sync_with_v0({ v0: targetName })} description={describe()}>
            {canSignIn && (
                <Button
                    variant="bordered"
                    size="sm"
                    onPress={() =>
                        openCloudSignInDialog({ store: backends, description: link ? signInHint : localSpaceHint })
                    }
                >
                    {m.desktop_connections_sign_in()}
                </Button>
            )}
            {canRetry && (
                <Button variant="bordered" size="sm" isPending={retrying} onPress={() => void retry()}>
                    {m.common_retry()}
                </Button>
            )}
            {canConnect && !canRetry && (
                <Button variant="bordered" size="sm" isPending={connecting} onPress={() => void connect()}>
                    {m.desktop_connections_connect()}
                </Button>
            )}
        </SettingsLayout.Row>
    );
});

function ConnectSpaceOrganizationDialog({
    projectName,
    teams,
    onConfirm,
}: {
    projectName: string;
    teams: readonly BackendTeam[];
    onConfirm: (teamId: string) => Promise<void>;
}) {
    const { modal } = useModalContext();
    const [selectedTeamId, setSelectedTeamId] = useState(
        () => teams.find(team => team.name === 'Personal')?.id ?? teams[0]!.id
    );
    const [pending, setPending] = useState(false);

    const submit = async () => {
        if (pending) return;
        setPending(true);
        try {
            await onConfirm(selectedTeamId);
            modal.cancel();
        } catch (error) {
            toast.error({ message: reasonOf(error) });
            setPending(false);
        }
    };

    return (
        <DialogLayout
            title={m.desktop_connections_sync_with_v0({ v0: projectName })}
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="contrast" isPending={pending}>
                    {m.desktop_connections_connect()}
                </Button>
            }
        >
            <Text color="secondary">{m.desktop_space_connect_choose_organization()}</Text>
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_space_organization_label()}</FormField.Label>
                <Select
                    aria-label={m.desktop_space_organization_label()}
                    selectedKey={selectedTeamId}
                    items={teams}
                    isDisabled={pending}
                    onSelectionChange={(key: unknown) => {
                        if (typeof key === 'string') setSelectedTeamId(key);
                    }}
                >
                    {team => (
                        <ListBoxItem id={team.id} textValue={team.name}>
                            {team.name}
                        </ListBoxItem>
                    )}
                </Select>
            </FormField>
        </DialogLayout>
    );
}
