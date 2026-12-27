import { folderNames } from '@clowdy/protocol';

import { isConnected } from './backendsView';

import type { BackendFolder, Project, ProjectFolder, ProjectInfo, WorkerBackendLink } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { Backends } from './backendsStore';

const syncQueues = new Map<string, Promise<void>>();

/** Portable Git sources match `apps/daemon/src/workspace-provisioning/gitRemote.ts`: HTTPS or SSH without embedded secrets. */
export function isPortableGitUrl(value: unknown): value is string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject control characters in portable Git sources
    if (typeof value !== 'string' || value.length > 2000 || /[\s\x00-\x1f\x7f\\]/.test(value)) return false;
    const host = '[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?';
    const scp = new RegExp(`^git@(${host}):([^/?#][^?#]*)$`);
    if (scp.test(value)) return true;
    const address = new RegExp(`^(https|ssh)://(git@)?(${host})(?::([0-9]+))?(/[^?#]+)$`).exec(value);
    if (!address || (address[1] === 'https' && address[2])) return false;
    try {
        const url = new URL(value);
        return !url.password && (!url.username || (url.protocol === 'ssh:' && url.username === 'git'));
    } catch {
        return false;
    }
}

/** The address without the login or the token of this computer, which an older clone may have in it and the Space must never get. */
export function portableGitUrl(value: string | undefined): string | null {
    const address = value?.replace(/^(https:\/\/)[^/?#]*@/i, '$1');
    return isPortableGitUrl(address) ? address : null;
}

export const goneFolderIds = (info: ProjectInfo | undefined): Set<string> =>
    new Set(info?.folders.filter(folder => folder.exists === false).map(folder => folder.folderId));

/** Matches a local folder ID or git remote URL to its corresponding backend `space_folders` record. */
export function resolveBackendFolderId(
    spaceFolders: readonly BackendFolder[],
    localFolders: readonly ProjectFolder[],
    targetFolderId: string,
    folderRemoteUrls?: ReadonlyMap<string, string | null>,
    bindings?: ReadonlyMap<string, string>
): string | undefined {
    const names = folderNames(localFolders);
    const index = localFolders.findIndex(folder => folder.id === targetFolderId);
    if (index === -1) return spaceFolders.find(folder => folder.id === targetFolderId)?.id;
    const bound = bindings?.get(localFolders[index]!.path);
    if (bound) return spaceFolders.find(folder => folder.id === bound)?.id;
    const targetName = names[index] ?? localFolders[index]!.path;
    const remoteUrl = folderRemoteUrls?.get(targetFolderId);
    if (remoteUrl) {
        const byGit = spaceFolders.find(folder => folder.git?.url === remoteUrl);
        if (byGit) return byGit.id;
    }
    return spaceFolders.find(folder => folder.name === targetName)?.id;
}

/** Read persisted identities only: null Git sources ensure discovery never scans home. Fail closed on read errors. */
export async function spaceFolderBindings(
    backends: Backends,
    backendId: string,
    spaceId: string,
    folders: readonly BackendFolder[],
    transport = backends.transport
): Promise<Map<string, string>> {
    if (!transport) return new Map();
    const result = await transport.discoverSpaceFolders({
        backendId,
        spaceId,
        folders: folders.map(folder => ({ id: folder.id, git: null })),
    });
    return new Map(
        result.folders.flatMap(folder => (folder.linkedPath ? [[folder.linkedPath, folder.folderId] as const] : []))
    );
}

function serializeSync(key: string, work: () => Promise<void>): Promise<void> {
    const previous = syncQueues.get(key) ?? Promise.resolve();
    const next = previous
        .catch(() => undefined)
        .then(work)
        .finally(() => {
            if (syncQueues.get(key) === next) syncQueues.delete(key);
        });
    syncQueues.set(key, next);
    return next;
}

/**
 * Keeps `space_folders` on a project's linked backend aligned with the local Space's folders and `origin` git URLs.
 * Never throws; intended for Space creation, folder add/remove, and background reconciliation.
 */
export function syncLocalSpaceFolders({
    backends,
    transport = backends.transport,
    linkOf = id => backends.linkOf(id),
    project,
    folderRemoteUrls,
    goneFolderIds,
    removedFolderNames,
    refreshSource,
}: {
    backends: Backends;
    transport?: Transport;
    linkOf?: (projectId: string) => WorkerBackendLink | undefined;
    project: Pick<Project, 'id' | 'folders' | 'personal'>;
    folderRemoteUrls?: ReadonlyMap<string, string | null>;
    /** Folders that are not on the disk now. They say nothing of their repository, and the Space keeps what it has. */
    goneFolderIds?: ReadonlySet<string>;
    removedFolderNames?: readonly string[];
    refreshSource?: () => void;
}): Promise<void> {
    const link = linkOf(project.id);
    const connection = link && backends.connectionOfBackend(link.backendId);
    if (!link || !connection || !isConnected(connection)) return Promise.resolve();

    const key = `${link.backendId}:${link.spaceId}:${project.id}`;
    return serializeSync(key, async () => {
        try {
            const existing = await backends.request<BackendFolder[]>(
                connection.id,
                'GET',
                `/v1/spaces/${encodeURIComponent(link.spaceId)}/folders`
            );
            const bindings = await spaceFolderBindings(backends, link.backendId, link.spaceId, existing, transport);
            const current = backends.connectionOf(connection.id);
            if (
                !current ||
                !isConnected(current) ||
                current.user?.id !== connection.user?.id ||
                current.backendId !== connection.backendId ||
                linkOf(project.id)?.spaceId !== link.spaceId ||
                linkOf(project.id)?.backendId !== link.backendId
            )
                return;
            const protectedIds = new Set(bindings.values());
            const names = folderNames(project.folders);
            let changed = false;

            for (const [index, folder] of project.folders.entries()) {
                if (goneFolderIds?.has(folder.id)) continue;
                const name = names[index] ?? folder.path;
                const hasCheckedRemote = folderRemoteUrls?.has(folder.id) ?? false;
                const gitUrl = hasCheckedRemote ? (folderRemoteUrls?.get(folder.id) ?? null) : null;
                const boundId = bindings.get(folder.path);
                if (boundId) {
                    // A linked folder follows the Space, which learns only an address it does not have.
                    const bound = existing.findIndex(candidate => candidate.id === boundId);
                    if (gitUrl && bound !== -1 && !existing[bound]!.git) {
                        existing[bound] = await backends.request<BackendFolder>(
                            connection.id,
                            'PATCH',
                            `/v1/spaces/${encodeURIComponent(link.spaceId)}/folders/${encodeURIComponent(boundId)}`,
                            { gitUrl }
                        );
                        changed = true;
                    }
                    continue;
                }
                const match =
                    (gitUrl ? existing.find(candidate => candidate.git?.url === gitUrl) : undefined) ??
                    existing.find(candidate => candidate.name === name);

                if (match && protectedIds.has(match.id)) continue;
                if (!match) {
                    const created = await backends.request<BackendFolder>(
                        connection.id,
                        'POST',
                        `/v1/spaces/${encodeURIComponent(link.spaceId)}/folders`,
                        { name, ...(gitUrl && { gitUrl }) }
                    );
                    existing.push(created);
                    changed = true;
                } else if (hasCheckedRemote && gitUrl !== (match.git?.url ?? null)) {
                    const updated = await backends.request<BackendFolder>(
                        connection.id,
                        'PATCH',
                        `/v1/spaces/${encodeURIComponent(link.spaceId)}/folders/${encodeURIComponent(match.id)}`,
                        { name, gitUrl }
                    );
                    const idx = existing.indexOf(match);
                    if (idx !== -1) existing[idx] = updated;
                    changed = true;
                }
            }

            if (removedFolderNames?.length) {
                const activeNames = new Set(names);
                for (const removedName of removedFolderNames) {
                    if (activeNames.has(removedName)) continue;
                    const obsolete = existing.filter(
                        candidate => candidate.name === removedName && !protectedIds.has(candidate.id)
                    );
                    for (const folder of obsolete) {
                        await backends.request(
                            connection.id,
                            'DELETE',
                            `/v1/spaces/${encodeURIComponent(link.spaceId)}/folders/${encodeURIComponent(folder.id)}`
                        );
                        changed = true;
                    }
                }
            }

            if (changed) refreshSource?.();
        } catch {
            // Backends offline or missing folder routes must never break local Space operations.
        }
    });
}
