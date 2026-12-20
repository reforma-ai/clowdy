import { describe, expect, it } from 'vitest';

import { matchingFolders, referenceOptions } from './referenceOptions';

const paths = [
    'apps/desktop/src/renderer/features/tasks/Screen.tsx',
    'apps/desktop/src/renderer/features/tasks/DetailPanel.tsx',
    'apps/desktop/src/renderer/features/files/openInFiles.ts',
    'apps/daemon/src/domain/tasks.ts',
    'README.md',
];

describe('the folders above the found files', () => {
    it('are the ones whose own name has the last word typed, and whose path has every word', () => {
        expect(matchingFolders(paths, 'tasks')).toEqual(['apps/desktop/src/renderer/features/tasks']);
        expect(matchingFolders(paths, 'renderer tasks')).toEqual(['apps/desktop/src/renderer/features/tasks']);
        expect(matchingFolders(paths, 'src')).toEqual(['apps/daemon/src', 'apps/desktop/src']);
        expect(matchingFolders(paths, 'zzz')).toEqual([]);
    });

    it('put the ones named after the first word first, then the shorter paths', () => {
        const found = ['a/b/srcs/x.ts', 'src/y.ts', 'a/src/z.ts', 'a/b/c/src/w.ts'];

        expect(matchingFolders(found, 'src')).toEqual(['src', 'a/src', 'a/b/srcs', 'a/b/c/src']);
    });

    it('are few: a folder list is not for scanning', () => {
        const found = Array.from({ length: 20 }, (_, index) => `d${index}/tasks/x.ts`);

        expect(matchingFolders(found, 'tasks')).toHaveLength(6);
    });
});

describe('the rows of the picker', () => {
    it('list the folders first, then the files, each by its name and then its folders, and say which group they are in', () => {
        const rows = referenceOptions(paths.slice(0, 2), 'tasks', 'fld_a', []);

        expect(rows.map(row => [row.id, row.label, row.group])).toEqual([
            ['apps/desktop/src/renderer/features/tasks/', 'tasks  apps/desktop/src/renderer/features', 'Folders'],
            [paths[0], 'Screen.tsx  apps/desktop/src/renderer/features/tasks', 'Files'],
            [paths[1], 'DetailPanel.tsx  apps/desktop/src/renderer/features/tasks', 'Files'],
        ]);
    });

    it('have no groups when no folder matches, and a file at the root is only its name', () => {
        const rows = referenceOptions(['README.md'], 'readme', 'fld_a', []);

        expect(rows.map(row => [row.id, row.label, row.group])).toEqual([['README.md', 'README.md', undefined]]);
    });

    it('turn off what the task points at already, and say it was added', () => {
        const rows = referenceOptions(paths.slice(0, 2), 'tasks', 'fld_a', [
            { folderId: 'fld_a', path: paths[0] as string },
            { folderId: 'fld_a', path: 'apps/desktop/src/renderer/features/tasks/' },
            { folderId: 'fld_b', path: paths[1] as string },
        ]);

        expect(rows.map(row => [row.id, row.isDisabled, row.description])).toEqual([
            ['apps/desktop/src/renderer/features/tasks/', true, 'Added'],
            [paths[0], true, 'Added'],
            [paths[1], false, undefined],
        ]);
    });
});
