import { listProjects } from '../db/projects';

import type { Store } from '../store';

/** Tells every project's clients that pending daemon sudo elevation requests changed, so they refetch `GET /v1/sudo/requests`. */
export function announceSudoRequestsChanged(store: Store): void {
    store.tx(() => {
        for (const project of listProjects(store.db)) {
            store.emit(project.id, { type: 'sudo.requests.changed' });
        }
    });
}
