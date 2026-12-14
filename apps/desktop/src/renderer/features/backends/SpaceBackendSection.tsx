import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { backends } from './backendsStore';
import { connectionName } from './backendsView';
import { openSpaceBackendDialog } from './SpaceBackendDialog';

import type { BackendSpace } from '@clowdy/protocol';

/** The name of the backend Space a link points at, once the backend answers; the id until then. */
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
 * Where a Space's tasks live: on this computer only, or on a Space of a collaboration backend. Changing it leaves the data where it
 * was (nothing is moved or deleted), and the section says so. Nothing in a window without the backends bridge.
 */
export function SpaceBackendSection({ projectId, projectName }: { projectId: string; projectName: string }) {
    const link = backends.linkOf(projectId);
    const connection = link && backends.connectionOfBackend(link.backendId);
    const spaceName = useSpaceName(
        connection?.kind !== 'local' ? connection?.id : undefined,
        connection?.kind !== 'local' ? link?.spaceId : undefined
    );

    if (!backends.available) return null;

    const otherConnected = backends.connected.filter(
        candidate => candidate.backendId && candidate.backendId !== link?.backendId
    );
    const description =
        link && connection
            ? connection.kind === 'local'
                ? connectionName(connection)
                : `${connectionName(connection)}, ${spaceName ?? m.desktop_connections_shared_space()}`
            : m.desktop_connections_backend_unavailable();

    return (
        <SettingsLayout.Section title={m.desktop_connections_backend()}>
            <SettingsLayout.Card>
                <SettingsLayout.Row title={m.desktop_connections_selected_backend()} description={description}>
                    {otherConnected.length > 0 && (
                        <Button
                            variant="filled"
                            color="secondary"
                            size="sm"
                            onPress={() => openSpaceBackendDialog({ store: backends, projectId, projectName })}
                        >
                            {m.desktop_connections_change()}
                        </Button>
                    )}
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}
