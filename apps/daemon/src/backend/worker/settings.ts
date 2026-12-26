import { BackendTaskClient, backendLinkOf, workerStoreFor } from '../client';
import { releaseDeletedSpaces } from './deletedSpaces';

import type { BackendResolvedSettings } from '@clowdy/protocol';
import type { RetentionPolicies } from '../../retention';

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

/** Resolves a linked Space's branch prefix asynchronously; returns `undefined` for unlinked projects. */
export async function spaceBranchPrefix(dataDir: string, projectId: string): Promise<string | undefined> {
    if (!backendLinkOf(dataDir, projectId)) return undefined;
    try {
        const settings = await settingsForProject(dataDir, projectId);
        return settings?.values.branchPrefix ?? 'clowdy';
    } catch {
        return persistedSettings(dataDir, projectId)?.values.branchPrefix ?? 'clowdy';
    }
}

function persistedSettings(dataDir: string, projectId: string): BackendResolvedSettings | undefined {
    const link = workerStoreFor(dataDir).linkOf(projectId);
    return link ? workerStoreFor(dataDir).settingsOf(link.membership.backendId, link.spaceId) : undefined;
}

/** Synchronous cached Space branch prefix for transaction-bound thread creation; returns `undefined` when unlinked. */
export function cachedSpaceBranchPrefix(dataDir: string, projectId: string): string | undefined {
    if (!backendLinkOf(dataDir, projectId)) return undefined;
    return persistedSettings(dataDir, projectId)?.values.branchPrefix ?? 'clowdy';
}

/**
 * Maintains Space-governed archive retention and branch prefixes independently of the legacy backend chat plane, and lets go of the Spaces that were deleted.
 */
export class SpaceSettingsPolicies {
    private timer: ReturnType<typeof setInterval> | undefined;

    constructor(private readonly dataDir: string) {}

    readonly policies: RetentionPolicies = {
        of: projectId =>
            workerStoreFor(this.dataDir).linkOf(projectId)
                ? (persistedSettings(this.dataDir, projectId)?.values.archiveRetention ?? 'never')
                : undefined,
        atLeast: projectId => workerStoreFor(this.dataDir).releasedRetention(projectId),
        all: () =>
            workerStoreFor(this.dataDir)
                .projectLinks()
                .map(({ projectId }) => persistedSettings(this.dataDir, projectId)?.values.archiveRetention ?? 'never'),
    };

    start(refreshMs = 10 * 60_000): void {
        void this.refresh();
        this.timer = setInterval(() => void this.refresh(), refreshMs);
        this.timer.unref?.();
    }

    async refresh(): Promise<void> {
        const store = workerStoreFor(this.dataDir);
        await releaseDeletedSpaces(store);
        if (store.isClosed) return;
        const links = store.projectLinks();
        await Promise.all(
            links.map(({ projectId }) => settingsForProject(this.dataDir, projectId).catch(() => undefined))
        );
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }
}
