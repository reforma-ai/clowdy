import { readdirSync, realpathSync, rmdirSync } from 'node:fs';

import { hasOnlyJunk } from '../../fs/junk';
import { workerStoreFor } from '../client';

import type { FolderSetupState } from '@clowdy/protocol';
import type { SpaceFolderLink } from './store';

/** The entries of a folder that count as the user's: what the system leaves in every folder it shows does not. `undefined` when there is no such folder. */
export function isEmptyFolder(path: string): boolean | undefined {
    try {
        return hasOnlyJunk(readdirSync(path));
    } catch {
        return undefined;
    }
}

/** Takes away a folder that was made for a Space and never used. Anything in it keeps it. */
export function removeUnusedFolder(path: string): void {
    try {
        rmdirSync(path);
    } catch {
        // Something is in it, or it is gone.
    }
}

/** A path as the links and the folders of a project are compared: without the links of the file system, as far as it is there. */
export const realPath = (path: string): string => {
    try {
        return realpathSync.native(path);
    } catch {
        return path;
    }
};

/** The links of a Space project's folders by path. A project of this machine alone, and a store that cannot be read, have none. */
export function folderLinksOf(dataDir: string, projectId: string): Map<string, SpaceFolderLink> {
    try {
        const worker = workerStoreFor(dataDir);
        const link = worker.linkOf(projectId);
        const links = link ? worker.folderLinks(link.membership.backendId, link.spaceId) : [];
        return new Map(links.map(item => [realPath(item.rootPath), item]));
    } catch {
        return new Map();
    }
}

/**
 * What a folder of a Space still needs here. `isRepository` is what git says of the path; an empty folder is never one, even when a repository is above it, and neither is one that is
 * still being cloned into.
 */
export function folderSetupState(
    link: SpaceFolderLink | undefined,
    path: string,
    isRepository: boolean,
    isCloning = false
): FolderSetupState | undefined {
    if (!link) return undefined;
    if (link.gitUrl && isCloning) return { cloneUrl: link.gitUrl, cloning: true };
    const isEmpty = isEmptyFolder(path);
    if (link.gitUrl) {
        if (isEmpty === false && isRepository) return undefined;
        return { cloneUrl: link.gitUrl, ...(isEmpty === false && { hasFiles: true as const }) };
    }
    return link.origin === 'placed' && isEmpty ? {} : undefined;
}
