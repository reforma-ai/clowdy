import { folderNames } from '@clowdy/protocol';

import { isPortableGitUrl } from '../../backends/spaceSync';

import type { FolderSetupRow } from '../../spaceFolders/SpaceFolderSetup';
import type { FolderView } from './projectView';

/** Same portable repository comparison as discovery on the daemon. */
function repositoryIdentity(url: string | undefined): string | undefined {
    if (!isPortableGitUrl(url)) return undefined;
    const scp = /^git@([^:]+):(.+)$/.exec(url);
    const parsed = new URL(scp ? `ssh://git@${scp[1]}/${scp[2]}` : url);
    const defaultPort = parsed.protocol === 'ssh:' ? '22' : '443';
    const port = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : '';
    const path = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
    return path ? `${parsed.hostname.toLowerCase()}${port}/${path}` : undefined;
}

/** Pairs the two sources for display. Only an explicit setup action can change the device binding. */
export function mergeSpaceFolderRows(
    views: readonly FolderView[],
    rows: readonly FolderSetupRow[]
): { view?: FolderView; setup?: FolderSetupRow }[] {
    const local: { view: FolderView; setup?: FolderSetupRow }[] = views.map(view => ({ view }));
    const unmatched = new Set(rows);

    function match(evidence: (view: FolderView, row: FolderSetupRow) => boolean): void {
        for (const entry of local) {
            if (entry.setup) continue;
            const matches = [...unmatched].filter(row => evidence(entry.view, row));
            if (matches.length !== 1) continue;
            const row = matches[0];
            if (local.some(other => other !== entry && !other.setup && evidence(other.view, row))) continue;
            entry.setup = row;
            unmatched.delete(row);
        }
    }

    match((view, row) => row.folder.id === view.folder.id);
    match((view, row) => row.linked && row.path === view.folder.path);
    match((view, row) => row.path === view.folder.path);

    const localRepos = new Map(views.map(view => [view, repositoryIdentity(view.remoteUrl)]));
    const cloudRepos = new Map(rows.map(row => [row, repositoryIdentity(row.folder.git?.url)]));
    const sameRepo = (view: FolderView, row: FolderSetupRow) => {
        const repository = localRepos.get(view);
        return repository !== undefined && repository === cloudRepos.get(row);
    };
    const noConflictingSource = (view: FolderView, row: FolderSetupRow) => !view.remoteUrl || !row.folder.git;
    match(
        (view, row) =>
            !row.path &&
            row.candidates.includes(view.folder.path) &&
            (noConflictingSource(view, row) || sameRepo(view, row))
    );

    // A uniquely matched repository can have another checkout on this device. Keep the active project path in its row.
    match(sameRepo);

    // A name alone cannot merge a newly discovered alternative checkout into the active path.
    const mayBeLegacy = (row: FolderSetupRow) => (row.linked || !row.path) && row.candidates.length === 0;

    // Generated suffixes disambiguate labels in the list but do not make their original names unique.
    const names = new Map(views.map(view => [view, folderNames([view.folder])[0]]));
    match(
        (view, row) =>
            mayBeLegacy(row) &&
            noConflictingSource(view, row) &&
            view.name === row.folder.name &&
            names.get(view) === view.name &&
            views.every(other => other === view || names.get(other) !== view.name)
    );

    return [...local, ...Array.from(unmatched, setup => ({ setup }))];
}
