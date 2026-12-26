import { expect, it } from 'vitest';

import { folderViews } from './projectView';
import { mergeSpaceFolderRows } from './spaceFolderRows';

import type { FolderSetupRow } from '../../spaceFolders/SpaceFolderSetup';

const row = (id: string, path?: string): FolderSetupRow => ({
    folder: { id, name: id, spaceId: 'space', git: null },
    ...(path && { path }),
    candidates: [],
});

it('pairs the folders by the path on the device, in the order of the project, and keeps the rest of both', () => {
    const [app, local] = folderViews(
        {
            folders: [
                { id: 'f1', path: '/work/app' },
                { id: 'f2', path: '/work/local' },
            ],
        },
        undefined
    );
    const shared = row('shared');
    const cloudApp = row('app', '/work/app');

    expect(mergeSpaceFolderRows([app!, local!], [shared, cloudApp])).toEqual([
        { view: app, setup: cloudApp },
        { view: local, setup: undefined },
        { setup: shared },
    ]);
});
