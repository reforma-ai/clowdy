import { describe, expect, it } from 'vitest';

import { folderViews } from './projectView';
import { mergeSpaceFolderRows } from './spaceFolderRows';

import type { FolderSetupRow } from '../../spaceFolders/SpaceFolderSetup';

function setupRow(id: string, name: string, url?: string, setup?: Partial<FolderSetupRow>): FolderSetupRow {
    return {
        folder: { id, name, spaceId: 'space', git: url ? { url } : null },
        linked: false,
        searched: true,
        candidates: [],
        destination: '',
        ...setup,
    };
}

describe('mergeSpaceFolderRows', () => {
    it('keeps the working paths and order when catalog entries have older paths or names', () => {
        const [main, notes, candidate, extra] = folderViews(
            {
                folders: [
                    { id: 'main', path: '/current/app' },
                    { id: 'notes-local', path: '/current/notes' },
                    { id: 'candidate-local', path: '/current/docs' },
                    { id: 'extra-local', path: '/current/extra' },
                ],
            },
            undefined
        );
        const cloudOnly = setupRow('cloud-only', 'Shared');
        const notesCloud = setupRow('notes-cloud', 'notes', undefined, { linked: true, path: '/managed/notes' });
        const mainCloud = setupRow('main', 'App before rename', undefined, { linked: true, path: '/managed/app' });
        const candidateCloud = setupRow('candidate-cloud', 'Docs before rename', 'https://git.example/team/docs', {
            candidates: ['/current/docs', '/old/docs'],
        });

        expect(
            mergeSpaceFolderRows([main, notes, candidate, extra], [cloudOnly, notesCloud, candidateCloud, mainCloud])
        ).toEqual([
            { view: main, setup: mainCloud },
            { view: notes, setup: notesCloud },
            { view: candidate, setup: candidateCloud },
            { view: extra },
            { setup: cloudOnly },
        ]);
    });

    it.each([
        { linked: true, path: '/managed/app' },
        { linked: false, searched: true, path: '/discovered/app', candidates: ['/discovered/app'] },
    ])('pairs a uniquely matching repository with the checkout already in use: $path', mapping => {
        const [view] = folderViews(
            { folders: [{ id: 'local', path: '/current/renamed' }] },
            { folders: [{ folderId: 'local', exists: true, chats: 0, remoteUrl: 'ssh://git@git.example:22/team/app' }] }
        );
        const setup = setupRow('cloud', 'app', 'https://git.example/team/app.git', mapping);

        expect(mergeSpaceFolderRows([view], [setup])).toEqual([{ view, setup }]);
    });

    it.each(['ssh://git@git.example:2222/team/app', 'git@git.example:other/app.git'])(
        'keeps an equally named folder separate when its source is %s',
        remoteUrl => {
            const [view] = folderViews(
                { folders: [{ id: 'local', path: '/current/app' }] },
                { folders: [{ folderId: 'local', exists: true, chats: 0, remoteUrl }] }
            );
            const setup = setupRow('cloud', 'app', 'https://git.example/team/app.git', {
                linked: true,
                path: '/managed/app',
            });

            expect(mergeSpaceFolderRows([view], [setup])).toEqual([{ view }, { setup }]);
        }
    );

    it('keeps distinct clones separate when the catalog identifies only their common source', () => {
        const remoteUrl = 'git@git.example:team/app.git';
        const [main, other] = folderViews(
            {
                folders: [
                    { id: 'main', path: '/current/app' },
                    { id: 'other', path: '/other/app' },
                ],
            },
            {
                folders: [
                    { folderId: 'main', exists: true, chats: 0, remoteUrl },
                    { folderId: 'other', exists: true, chats: 0, remoteUrl },
                ],
            }
        );
        const setup = setupRow('cloud', 'app', remoteUrl, { linked: true, path: '/managed/app' });

        expect(mergeSpaceFolderRows([main, other], [setup])).toEqual([{ view: main }, { view: other }, { setup }]);
    });
});
