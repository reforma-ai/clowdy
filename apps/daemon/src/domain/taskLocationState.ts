import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { parseWorktrees, placeOf } from '../git/state';
import { gitRead } from './git';
import { requireProject } from './projects';

import type { TaskDetail, TaskLocationState } from '@clowdy/protocol';
import type { Store } from '../store';

/** Verify the checkout's .git metadata still points to the trusted repository. */
async function belongsToRepository(path: string, common: string): Promise<boolean> {
    try {
        const marker = join(path, '.git');
        const info = await stat(marker);
        let gitdir: string;
        if (info.isDirectory()) {
            gitdir = marker;
        } else {
            if (!info.isFile() || info.size > 4096) return false;
            const text = await readFile(marker, 'utf8');
            if (!text.startsWith('gitdir: ')) return false;
            gitdir = resolve(path, text.slice(8).trimEnd());
        }
        const realGitdir = await placeOf(gitdir);
        if (!realGitdir) return false;
        if (realGitdir === common) return true;
        const commonFile = join(realGitdir, 'commondir');
        const size = await stat(commonFile);
        if (!size.isFile() || size.size > 4096) return false;
        const pointer = (await readFile(commonFile, 'utf8')).trimEnd();
        const actual = await placeOf(resolve(realGitdir, pointer));
        const backlink = join(realGitdir, 'gitdir');
        const backlinkInfo = await stat(backlink);
        if (!backlinkInfo.isFile() || backlinkInfo.size > 4096) return false;
        const target = (await readFile(backlink, 'utf8')).trimEnd();
        const [linkedMarker, realMarker] = await Promise.all([placeOf(resolve(realGitdir, target)), placeOf(marker)]);
        // Registered linked-worktree metadata sits directly inside the common directory's worktrees directory.
        return (
            actual === common &&
            realMarker !== undefined &&
            linkedMarker === realMarker &&
            dirname(dirname(realGitdir)) === common &&
            dirname(realGitdir) === join(common, 'worktrees')
        );
    } catch {
        return false;
    }
}

/** Read Git only from the space's configured folders, never from a declared path. */
export async function taskDetailWithLocations(store: Store, detail: TaskDetail): Promise<TaskDetail> {
    const locations = detail.task.locations ?? [];
    if (locations.length === 0) return detail;
    const project = requireProject(store, detail.task.projectId);
    const lists = await Promise.all(
        project.folders.map(async folder => {
            const [read, commonRead] = await Promise.all([
                gitRead(folder.path, ['worktree', 'list', '--porcelain', '-z']),
                gitRead(folder.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
            ]);
            if (!read.ok || !commonRead.ok) return [];
            const common = await placeOf(commonRead.stdout.trim());
            if (!common) return [];
            return parseWorktrees(read.stdout)
                .filter(entry => !entry.bare && !entry.prunable && entry.locked === undefined)
                .map(entry => ({ entry, common }));
        })
    );
    // A worktree verifies a location only when git lists it at the location's real path (`same` below), so only those are checked on the disk: a repository with
    // a hundred worktrees costs a few reads for the task's locations, not seven for every worktree, each time the task is shown.
    const comparable = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
    const located = await Promise.all(
        locations.map(async location => {
            const [path, parent] = await Promise.all([placeOf(location.path), placeOf(dirname(location.path))]);

            return { location, path, namedPath: parent && join(parent, basename(location.path)) };
        })
    );
    const wanted = new Set(located.flatMap(({ path }) => (path ? [comparable(path)] : [])));
    const resolved = await Promise.all(
        lists
            .flat()
            .filter(({ entry }) => wanted.has(comparable(resolve(entry.path))))
            .map(async ({ entry, common }) => {
                const [path, info, belongs] = await Promise.all([
                    placeOf(entry.path),
                    stat(entry.path).catch(() => undefined),
                    belongsToRepository(entry.path, common),
                ]);
                const listed = resolve(entry.path);
                const same =
                    process.platform === 'win32' ? path?.toLowerCase() === listed.toLowerCase() : path === listed;
                return path && same && info?.isDirectory() && belongs ? { path, entry } : undefined;
            })
    );
    const states: TaskLocationState[] = located.map(({ location, path, namedPath }) => {
        const namedEntry = namedPath && lists.flat().find(item => resolve(item.entry.path) === namedPath);
        if (namedEntry && path !== namedPath) return { id: location.id, path: location.path };
        const match = path && resolved.find(item => item?.path === path);
        if (!match) return { id: location.id, path: location.path };
        if (match.entry.branch) return { id: location.id, path: location.path, branch: match.entry.branch };
        return match.entry.head
            ? { id: location.id, path: location.path, branch: match.entry.head.slice(0, 7), detached: true }
            : { id: location.id, path: location.path };
    });
    return { ...detail, locationStates: states };
}
