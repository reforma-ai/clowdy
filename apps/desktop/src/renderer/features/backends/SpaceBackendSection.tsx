import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { CLOUD_BACKEND_NAME } from '../../../shared/backends';
import { migrateSpaceToBackend } from './backendActions';
import { type Backends, backends } from './backendsStore';
import { connectionName, isConnected } from './backendsView';
import { openCloudSignInDialog } from './RemoteControlDialogs';

import type { BackendSpace } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';

/** Resolves whether `projectId` lives on a remote backend, locally, or has no link yet. */
export function spaceSyncStatus(store: Backends, projectId: string) {
    const link = store.linkOf(projectId);
    const connection = link && store.connectionOfBackend(link.backendId);
    const remoteTarget = store.activeRemote;
    const defaultTargetName = remoteTarget ? connectionName(remoteTarget) : CLOUD_BACKEND_NAME;
    const localBackendId = store.connections.find(candidate => candidate.kind === 'local')?.backendId;
    const isSyncedRemote = Boolean(link && connection && connection.kind !== 'local');
    const isLocal = Boolean(link && connection?.kind === 'local');
    const isRemoteOffline = Boolean(link && !connection && (!localBackendId || link.backendId !== localBackendId));
    const syncedName = isSyncedRemote && connection ? connectionName(connection) : defaultTargetName;

    return {
        link,
        connection,
        remoteTarget,
        defaultTargetName,
        isSyncedRemote,
        isLocal,
        isRemoteOffline,
        syncedName,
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

/**
 * Sync toggle row for a Space: local Spaces (including Personal) can be migrated into the active Cloud/remote backend,
 * prompting sign-in first when disconnected.
 */
export const SpaceSyncRow = observer(function SpaceSyncRow({
    projectId,
    projectName,
}: {
    projectId: string;
    projectName: string;
}) {
    const [syncing, setSyncing] = useState(false);
    const { link, connection, remoteTarget, defaultTargetName, isSyncedRemote, isLocal, isRemoteOffline, syncedName } =
        spaceSyncStatus(backends, projectId);
    const spaceName = useSpaceName(
        connection?.kind !== 'local' ? connection?.id : undefined,
        connection?.kind !== 'local' ? link?.spaceId : undefined
    );

    if (!backends.available) return null;

    const remoteReady = Boolean(remoteTarget && isConnected(remoteTarget));

    const confirmSync = (targetConnection: BackendConnection) => {
        if (syncing) return;
        const targetName = connectionName(targetConnection);
        openConfirmModal({
            title: m.desktop_connections_sync_space_confirm_title({
                space: projectName,
                backend: targetName,
            }),
            message: m.desktop_connections_sync_space_confirm_message({ backend: targetName }),
            confirmLabel: m.desktop_connections_sync_space_action(),
            errorIn: 'dialog',
            onConfirm: async () => {
                setSyncing(true);
                try {
                    const result = await migrateSpaceToBackend(backends, {
                        projectId,
                        projectName,
                        targetConnection,
                    });
                    if (!result.ok) throw new Error(result.message);
                    toast.success({
                        message: m.desktop_connections_space_synced_to_v0({ v0: targetName }),
                    });
                } finally {
                    setSyncing(false);
                }
            },
        });
    };

    const title = m.desktop_connections_sync_with_v0({ v0: syncedName });
    const description = isSyncedRemote
        ? spaceName && spaceName !== projectName
            ? m.desktop_connections_synced_as_v0_on_v1({ v0: spaceName, v1: syncedName })
            : m.desktop_connections_synced_with_v0_desc({ v0: syncedName })
        : isLocal
          ? remoteReady
              ? m.desktop_connections_sync_space_local_desc({ v0: defaultTargetName })
              : m.desktop_connections_sign_in_to_sync_space({ v0: defaultTargetName })
          : m.desktop_connections_backend_unavailable();

    return (
        <SettingsLayout.Row title={title} description={description}>
            <Switch
                size="sm"
                isSelected={isSyncedRemote || isRemoteOffline}
                isDisabled={!isLocal || isSyncedRemote || isRemoteOffline}
                isPending={syncing}
                aria-label={title}
                onChange={next => {
                    if (!next || !isLocal) return;
                    if (remoteTarget && isConnected(remoteTarget)) {
                        confirmSync(remoteTarget);
                    } else {
                        openCloudSignInDialog({
                            store: backends,
                            description: m.desktop_connections_sign_in_to_sync_space({ v0: defaultTargetName }),
                            onSignedIn: target => confirmSync(target),
                        });
                    }
                }}
            />
        </SettingsLayout.Row>
    );
});

/** Standalone `Space` sync card used for Personal Spaces (which have no Name row). */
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
