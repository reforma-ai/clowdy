import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { backends } from './backendsStore';
import { SharedPreferences } from './SharedPreferences';
import { Waiting } from './Waiting';

import type { BackendSpace } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';

export const LinkedPreferences = observer(function LinkedPreferences({ projectId }: { projectId: string }) {
    const link = backends.linkOf(projectId);
    if (!link) return null;
    const connection = backends.connectionOfBackend(link.backendId);
    if (!connection || !backends.connected.includes(connection))
        return (
            <Text variant="sm" color="secondary">
                {m.desktop_connections_shared_preferences_unavailable()}
            </Text>
        );
    return (
        <LinkedSpace
            key={JSON.stringify([connection.id, connection.backendId, connection.user?.id, link.spaceId])}
            connection={connection}
            spaceId={link.spaceId}
        />
    );
});

function LinkedSpace({ connection, spaceId }: { connection: BackendConnection; spaceId: string }) {
    const [space, setSpace] = useState<BackendSpace>();
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        let active = true;
        void backends.request<BackendSpace>(connection.id, 'GET', `/v1/spaces/${encodeURIComponent(spaceId)}`).then(
            value => {
                if (active) setSpace(value);
            },
            () => {
                if (active) setFailed(true);
            }
        );
        return () => {
            active = false;
        };
    }, [connection.id, spaceId]);
    return space ? (
        <SharedPreferences choice={{ connection, space }} />
    ) : failed ? (
        <Text variant="sm" color="secondary" role="alert">
            {m.desktop_connections_shared_preferences_unavailable()}
        </Text>
    ) : (
        <Waiting />
    );
}
