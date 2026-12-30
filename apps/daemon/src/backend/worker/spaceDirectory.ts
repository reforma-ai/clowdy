import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import { listProjects } from '../../db/projects';
import { canonicalMissingAware } from '../../domain/projects';
import { pathKey, projectSlug } from '../../domain/workspaces';
import { invalid } from '../../errors';
import { isBelow } from '../../fs/paths';

import type { GitCloneSpace, GitCloneTarget } from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { WorkerStore } from './store';

function entryAt(path: string) {
    try {
        return lstatSync(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw invalid(`Couldn't read ${path}`);
    }
}

export function registeredFolderRoots({ store }: Services, worker: WorkerStore): string[] {
    return [
        ...worker.knownFolderRoots(),
        ...listProjects(store.db).flatMap(project => project.folders.map(folder => folder.path)),
    ].map(canonicalMissingAware);
}

/** Selects a readable parent on this device. Previewing it reserves the name without creating a folder. */
export function spaceProjectsDirectory(
    services: Services,
    worker: WorkerStore,
    { backendId = '', spaceId, spaceName }: GitCloneSpace
): string {
    const projects = canonicalMissingAware(services.config.projectsDir);
    let roots: string[] | undefined;
    const name = worker.spaceDirectoryName(
        backendId,
        spaceId,
        projectSlug({ id: 'space', name: spaceName }),
        (name, reserved) => {
            const path = join(projects, name);
            const entry = entryAt(path);
            if (reserved) return Boolean(entry && (!entry.isDirectory() || entryAt(join(path, '.git'))));
            if (entry) return true;
            roots ??= registeredFolderRoots(services, worker);
            return roots.some(root => isBelow(path, root, { allowSelf: true }));
        }
    );
    return join(projects, name);
}

/** An empty checkout created for another folder is already spoken for. Its own clone action uses its saved path. */
export function spaceCloneTarget(
    services: Services,
    worker: WorkerStore,
    url: string,
    space: GitCloneSpace
): GitCloneTarget {
    const parent = spaceProjectsDirectory(services, worker, space);
    const target = services.gitClone.target(url, undefined, parent);
    if (!target.path || target.blocked) return target;
    const path = pathKey(canonicalMissingAware(target.path));
    return registeredFolderRoots(services, worker).some(root => pathKey(root) === path)
        ? { ...target, blocked: `${target.path} is already assigned to a Space folder` }
        : target;
}
