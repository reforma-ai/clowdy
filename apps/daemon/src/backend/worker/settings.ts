import { builtinRoles, DEFAULT_BRANCH_PREFIX } from '@clowdy/protocol';

import { BackendTaskClient, backendLinkOf, workerStoreFor } from '../client';
import { releaseDeletedSpaces } from './deletedSpaces';

import type {
    ArchiveRetention,
    BackendResolvedSettings,
    BackendSettings,
    DelegationRoleProfile,
} from '@clowdy/protocol';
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

/**
 * The setting as the account, the Space or the Organization chose it. `undefined` when nobody did: the backend then answers with its own default, which is no
 * policy, and the choice of this computer holds.
 */
export function chosenSetting<K extends keyof BackendSettings>(
    settings: BackendResolvedSettings,
    key: K
): BackendSettings[K] | undefined {
    return settings.sources?.[key] === 'default' ? undefined : settings.values[key];
}

/** Resolves a linked Space's branch prefix asynchronously; `undefined` for unlinked projects and where nobody chose one, so the prefix of this computer holds. */
export async function spaceBranchPrefix(dataDir: string, projectId: string): Promise<string | undefined> {
    if (!backendLinkOf(dataDir, projectId)) return undefined;
    try {
        const settings = await settingsForProject(dataDir, projectId);
        return settings && chosenSetting(settings, 'branchPrefix');
    } catch {
        return cachedSpaceBranchPrefix(dataDir, projectId);
    }
}

/** Reads the settings of a linked Space again, with the roles of its Organization. What was read last stays when the backend does not answer. */
export async function refreshSpaceSettings(dataDir: string, projectId: string): Promise<void> {
    try {
        await settingsForProject(dataDir, projectId);
    } catch {}
}

/**
 * The roles of the Organization the project's Space belongs to, as this device received them last. `undefined` for an unlinked project, from a backend that does not
 * have them, and for a Personal organization that no device has moved its roles to yet.
 */
export function cachedOrganizationRoles(dataDir: string, projectId: string): DelegationRoleProfile[] | undefined {
    const list = backendLinkOf(dataDir, projectId) && persistedSettings(dataDir, projectId)?.roles;
    if (!list || !Array.isArray(list.roles) || (list.personal && list.revision === 0)) return undefined;
    return list.roles.some(({ id }) => id === 'default')
        ? list.roles
        : [...builtinRoles().filter(({ id }) => id === 'default'), ...list.roles];
}

/** Whether the Space of the project is on a backend whose answer about its settings, with the roles of the Organization, never came. */
export const awaitsOrganizationRoles = (dataDir: string, projectId: string): boolean =>
    backendLinkOf(dataDir, projectId) !== undefined && persistedSettings(dataDir, projectId) === undefined;

function persistedSettings(dataDir: string, projectId: string): BackendResolvedSettings | undefined {
    const link = workerStoreFor(dataDir).linkOf(projectId);
    return link ? workerStoreFor(dataDir).settingsOf(link.membership.backendId, link.spaceId) : undefined;
}

/**
 * Synchronous cached Space branch prefix for transaction-bound thread creation; `undefined` when unlinked and where nobody chose one. A Space whose settings were
 * never read may have a prefix this computer does not know, so it gets the default.
 */
export function cachedSpaceBranchPrefix(dataDir: string, projectId: string): string | undefined {
    if (!backendLinkOf(dataDir, projectId)) return undefined;
    const settings = persistedSettings(dataDir, projectId);
    return settings ? chosenSetting(settings, 'branchPrefix') : DEFAULT_BRANCH_PREFIX;
}

/**
 * Maintains Space-governed archive retention and branch prefixes independently of the legacy backend chat plane, and lets go of the Spaces that were deleted.
 */
export class SpaceSettingsPolicies {
    private timer: ReturnType<typeof setInterval> | undefined;

    constructor(private readonly dataDir: string) {}

    readonly policies: RetentionPolicies = {
        of: projectId => (workerStoreFor(this.dataDir).linkOf(projectId) ? this.#retentionOf(projectId) : undefined),
        atLeast: projectId => workerStoreFor(this.dataDir).releasedRetention(projectId),
        all: () =>
            workerStoreFor(this.dataDir)
                .projectLinks()
                .flatMap(({ projectId }) => this.#retentionOf(projectId) ?? []),
    };

    /** Deletes nothing while the Space's settings are unknown: it may keep its chats longer than this computer does. */
    #retentionOf(projectId: string): ArchiveRetention | undefined {
        const settings = persistedSettings(this.dataDir, projectId);
        return settings ? chosenSetting(settings, 'archiveRetention') : 'never';
    }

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
        await Promise.all(links.map(({ projectId }) => refreshSpaceSettings(this.dataDir, projectId)));
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }
}
