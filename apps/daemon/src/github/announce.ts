import { listProjects } from '../db/projects';

import type { Store } from '../store';

/**
 * Tells every project's clients that what Settings > Source control > GitHub shows changed, so they fetch `GET /v1/github` again. It opens its own transaction (one that is
 * already open is joined), because the callers that matter most, an install that printed a line and a login program that printed its code, run from timers and streams,
 * where `store.emit` alone throws.
 */
export function announceGitHubChanged(store: Store): void {
    store.tx(() => {
        for (const project of listProjects(store.db)) {
            store.emit(project.id, { type: 'github.changed' });
        }
    });
}

/** Tells every project's clients that what Settings > Source control > GitLab shows changed, so they fetch `GET /v1/gitlab` again. */
export function announceGitLabChanged(store: Store): void {
    store.tx(() => {
        for (const project of listProjects(store.db)) {
            store.emit(project.id, { type: 'gitlab.changed' });
        }
    });
}
