import { listProjects } from '../db/projects';

import type { Store } from '../store';

/** Tells every project's clients that device tools changed, so they refetch `GET /v1/tools`. */
export function announceToolsChanged(store: Store): void {
    store.tx(() => {
        for (const project of listProjects(store.db)) {
            store.emit(project.id, { type: 'tools.changed' });
        }
    });
}
