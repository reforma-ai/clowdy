import { BackendTaskClient, backendLinkOf } from '../client';

import type { BackendResolvedSettings } from '@clowdy/protocol';

/** Shared choices for a linked execution. Failure never falls back to local app_settings.
 * Callers retain local provider discovery, quotas and secrets; unlinked projects keep local semantics.
 */
export async function settingsForProject(
    dataDir: string,
    projectId: string
): Promise<BackendResolvedSettings | undefined> {
    const link = backendLinkOf(dataDir, projectId);
    if (!link) return undefined;
    return new BackendTaskClient(link).request<BackendResolvedSettings>('GET', '/settings/resolved');
}
