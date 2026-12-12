import { BackendTaskClient, backendLinkOf, workerStoreFor } from '../client';

import type { ArchiveRetention, BackendResolvedSettings } from '@clowdy/protocol';
import type { RetentionPolicies } from '../../retention';

const branchPrefixes = new Map<string, Map<string, string>>();
const retentions = new Map<string, Map<string, ArchiveRetention>>();

function cacheSettings(dataDir: string, projectId: string, settings: BackendResolvedSettings | undefined): void {
    if (!settings) return;
    if (settings.values.branchPrefix !== undefined) {
        const byProject = branchPrefixes.get(dataDir) ?? new Map<string, string>();
        byProject.set(projectId, settings.values.branchPrefix);
        branchPrefixes.set(dataDir, byProject);
    }
    if (settings.values.archiveRetention !== undefined) {
        const byProject = retentions.get(dataDir) ?? new Map<string, ArchiveRetention>();
        byProject.set(projectId, settings.values.archiveRetention);
        retentions.set(dataDir, byProject);
    }
}

/** Shared choices for a linked execution. Failure never falls back to local app_settings.
 * Callers retain local provider discovery, quotas and secrets; unlinked projects keep local semantics.
 */
export async function settingsForProject(
    dataDir: string,
    projectId: string
): Promise<BackendResolvedSettings | undefined> {
    const link = backendLinkOf(dataDir, projectId);
    if (!link) return undefined;
    const settings = await new BackendTaskClient(link).request<BackendResolvedSettings>('GET', '/settings/resolved');
    cacheSettings(dataDir, projectId, settings);
    return settings;
}

/** Resolves a linked Space's branch prefix asynchronously; returns `undefined` for unlinked projects. */
export async function spaceBranchPrefix(dataDir: string, projectId: string): Promise<string | undefined> {
    if (!backendLinkOf(dataDir, projectId)) return undefined;
    try {
        const settings = await settingsForProject(dataDir, projectId);
        return settings?.values.branchPrefix ?? branchPrefixes.get(dataDir)?.get(projectId) ?? 'clowdy';
    } catch {
        return branchPrefixes.get(dataDir)?.get(projectId) ?? 'clowdy';
    }
}

/** Synchronous cached Space branch prefix for transaction-bound thread creation; returns `undefined` when unlinked. */
export function cachedSpaceBranchPrefix(dataDir: string, projectId: string): string | undefined {
    if (!backendLinkOf(dataDir, projectId)) return undefined;
    return branchPrefixes.get(dataDir)?.get(projectId) ?? 'clowdy';
}

/** Maintains Space-governed archive retention and branch prefixes independently of the legacy backend chat plane. */
export class SpaceSettingsPolicies {
    private timer: ReturnType<typeof setInterval> | undefined;

    constructor(private readonly dataDir: string) {}

    readonly policies: RetentionPolicies = {
        of: projectId =>
            workerStoreFor(this.dataDir).linkOf(projectId)
                ? (retentions.get(this.dataDir)?.get(projectId) ?? 'never')
                : undefined,
        all: () => [...(retentions.get(this.dataDir)?.values() ?? [])],
    };

    start(refreshMs = 10 * 60_000): void {
        void this.refresh();
        this.timer = setInterval(() => void this.refresh(), refreshMs);
        this.timer.unref?.();
    }

    async refresh(): Promise<void> {
        const links = workerStoreFor(this.dataDir).projectLinks();
        const cached = retentions.get(this.dataDir);
        if (cached) {
            for (const projectId of cached.keys()) {
                if (!links.some(link => link.projectId === projectId)) cached.delete(projectId);
            }
        }
        await Promise.all(
            links.map(({ projectId }) => settingsForProject(this.dataDir, projectId).catch(() => undefined))
        );
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }
}
