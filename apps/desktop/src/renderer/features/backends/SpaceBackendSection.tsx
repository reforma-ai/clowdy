import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { useEffect, useState } from 'react';

import { backends } from './backendsStore';
import { connectionName } from './backendsView';
import { openSpaceBackendDialog } from './SpaceBackendDialog';

import type { BackendSpace } from '@clowdy/protocol';

export const THIS_COMPUTER_ONLY = 'This computer only';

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
    const spaceName = useSpaceName(connection?.id, link?.spaceId);

    if (!backends.available) return null;

    const description = !link
        ? THIS_COMPUTER_ONLY
        : connection
          ? `${connectionName(connection)}, ${spaceName ?? link.spaceId}`
          : 'A backend that is not connected now';

    return (
        <SettingsLayout.Section
            title="Backend"
            description="Changing the backend leaves existing tasks where they are. Local chats stay on this computer."
        >
            <SettingsLayout.Card>
                <SettingsLayout.Row title="Tasks live on" description={description}>
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        onPress={() => openSpaceBackendDialog({ store: backends, projectId, projectName })}
                    >
                        Change backend
                    </Button>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}
