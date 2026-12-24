import { existsSync } from 'node:fs';
import { folderNames, mainFolder } from '@clowdy/protocol';

import { cachedGitRead } from '../domain/git';
import { unavailable } from '../errors';
import { TtlCache } from '../lib/cache';
import { listProjectFiles } from './list';
import { searchPaths } from './rank';

import type { Project, ProjectFileMatch, ProjectFolder } from '@clowdy/protocol';
import type { Place } from '../domain/places';

/** A person types a few letters at a time; listing the folder for each would be a git run per key. */
const LIST_TTL_MS = 5000;

/** The files of a project that can be mentioned in a message, found by name. */
export class FilesService {
    private lists = new TtlCache<string[]>();

    /**
     * The files of the project's folders whose path contains every word of `query`, best match first, at most `limit`. With several folders a
     * path is matched with the folder's name in front (`web/src/app.ts`), so typing the name finds its files. A missing folder other than the
     * main one is skipped.
     *
     * With a `place` that is a worktree, the worktree's files are listed in place of its folder's own checkout (a file only the worktree has is found, one only the
     * checkout has is not), under the folder's own name and id; the other folders are listed as before.
     */
    async search(project: Project, query: string, limit: number, place?: Place): Promise<ProjectFileMatch[]> {
        const main = mainFolder(project);
        const rootOf = (folder: ProjectFolder) => (place?.folder.id === folder.id ? place.path : folder.path);

        if (!existsSync(rootOf(main))) {
            throw unavailable(
                `The ${rootOf(main) === main.path ? 'space folder' : 'worktree'} ${rootOf(main)} is missing`
            );
        }

        if (project.folders.length === 1) {
            return searchPaths(await this.list(rootOf(main)), query, limit).map(path => ({ folderId: main.id, path }));
        }

        const names = folderNames(project.folders);
        const byKey = new Map<string, ProjectFileMatch>();

        await Promise.all(
            project.folders.map(async (folder, index) => {
                if (!existsSync(rootOf(folder))) {
                    return;
                }

                for (const path of await this.list(rootOf(folder))) {
                    byKey.set(`${names[index]}/${path}`, { folderId: folder.id, path });
                }
            })
        );

        return searchPaths([...byKey.keys()], query, limit).map(key => byKey.get(key) as ProjectFileMatch);
    }

    /** The files of a folder, as paths relative to it, from the cache: one listing per folder every few seconds. */
    list(root: string): Promise<string[]> {
        return cachedGitRead(this.lists, root, async () => ({
            value: await listProjectFiles(root),
            keepMs: LIST_TTL_MS,
        }));
    }
}
