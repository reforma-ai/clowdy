import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { backends } from './backendsStore';
import { SharedPreferences } from './SharedPreferences';

import type { BackendSpace } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';

export const LinkedPreferences = observer(function LinkedPreferences({ projectId }: { projectId: string }) {
    const link = backends.linkOf(projectId);
    if (!link || !backends.bridge) return null;
    const connection = backends.connectionOfBackend(link.backendId);
    if (!connection || !backends.connected.includes(connection) || connection.kind === 'local' || connection.ssh)
        return null;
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
    useEffect(() => {
        let active = true;
        void backends.request<BackendSpace>(connection.id, 'GET', `/v1/spaces/${encodeURIComponent(spaceId)}`).then(
            value => {
                if (active) setSpace(value);
            },
            () => undefined
        );
        return () => {
            active = false;
        };
    }, [connection.id, spaceId]);
    return space ? <SharedPreferences choice={{ connection, space }} /> : null;
}
