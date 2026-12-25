import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { CLOUD_BACKEND_NAME } from '../../bridge/backends';
import { reasonOf } from '../remote/remoteActions';
import { linkProjectToBackend, prepareRemoteSpace } from './backendActions';
import { type Backends, backends } from './backendsStore';
import { connectionName, isConnected } from './backendsView';
import { openCloudSignInDialog } from './RemoteControlDialogs';

import type { BackendSpace } from '@clowdy/protocol';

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

/** The name of the backend Space a link points at, once the backend answers; undefined until then. */
function useSpaceName(connectionId: string | undefined, spaceId: string | undefined): string | undefined {
    const [name, setName] = useState<string>();

    useEffect(() => {
        setName(undefined);

        if (!connectionId || !spaceId) return;

        let current = true;

        backends.request<BackendSpace>(connectionId, 'GET', `/v1/spaces/${encodeURIComponent(spaceId)}`).then(
            space => current && setName(space.name),
            () => undefined
        );

        return () => {
            current = false;
        };
    }, [connectionId, spaceId]);

    return name;
}

/** The backend a Space syncs with, with the way back when it needs a sign-in or does not answer. */
export const SpaceSyncRow = observer(function SpaceSyncRow({
    projectId,
    projectName,
}: {
    projectId: string;
    projectName: string;
}) {
    const [retrying, setRetrying] = useState(false);
    const [connecting, setConnecting] = useState(false);
    const { link, connection, isSyncedRemote, isAccountMismatch, needsSignIn, targetName } = spaceSyncStatus(
        backends,
        projectId
    );
    const active = backends.activeRemote;
    const canConnect =
        !isSyncedRemote &&
        !needsSignIn &&
        !isAccountMismatch &&
        (!link || !connection) &&
        Boolean(active && isConnected(active));
    const spaceName = useSpaceName(
        isSyncedRemote ? connection?.id : undefined,
        isSyncedRemote ? link?.spaceId : undefined
    );

    if (!backends.available) return null;

    const signInHint = m.desktop_connections_sign_in_to_access_synced_space({ v0: targetName });
    const canRetry = connection?.status === 'unreachable' && !connection.ssh;

    const describe = () => {
        if (isSyncedRemote)
            return spaceName && spaceName !== projectName
                ? m.desktop_connections_synced_as_v0_on_v1({ v0: spaceName, v1: targetName })
                : m.desktop_connections_synced_with_v0_desc({ v0: targetName });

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

    const connect = async () => {
        if (!active || !isConnected(active) || connecting) return;

        setConnecting(true);

        try {
            const prepared = await prepareRemoteSpace(backends, active, projectName);
            const result = await linkProjectToBackend(backends, projectId, {
                connection: active,
                space: { id: prepared.spaceId },
            });

            if (!result.ok) toast.error({ message: result.message });
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setConnecting(false);
        }
    };

    return (
        <SettingsLayout.Row title={m.desktop_connections_sync_with_v0({ v0: targetName })} description={describe()}>
            {needsSignIn && (
                <Button
                    variant="bordered"
                    size="sm"
                    onPress={() => openCloudSignInDialog({ store: backends, description: signInHint })}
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

/** Standalone `Space` card used for the Personal Space, which has no Name row. */
export const SpaceBackendSection = observer(function SpaceBackendSection({
    projectId,
    projectName,
}: {
    projectId: string;
    projectName: string;
}) {
    if (!backends.available) return null;

    return (
        <SettingsLayout.Section title="Space">
            <SettingsLayout.Card>
                <SpaceSyncRow projectId={projectId} projectName={projectName} />
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});
