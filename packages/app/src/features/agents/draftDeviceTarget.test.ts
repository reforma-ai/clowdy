import { describe, expect, it } from 'vitest';

import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { draftDeviceTarget } from './draftDeviceTarget';

import type { DaemonMachineChoice } from '../../stores/RootStore';

describe('draft device targets', () => {
    it('leaves an unmatched selected folder unresolved instead of choosing another repository', () => {
        const data = createFixtureData();
        const choice: DaemonMachineChoice = {
            daemonId: 'device-2',
            name: 'Device 2',
            isLocal: false,
            online: true,
            linked: true,
            status: 'connected',
            binding: {
                daemonId: 'device-2',
                isLocal: false,
                status: 'connected',
                transport: new FixtureTransport({ data }),
                project: { ...data.projects[0]!, folders: [{ id: 'other-folder', path: '/srv/other' }] },
            },
        };
        const target = draftDeviceTarget({
            choice,
            catalog: [{ id: 'catalog-other', spaceId: 'space', name: 'other', git: null }],
            sourceFolders: [{ id: 'notes', path: '/work/notes' }],
            sourceFolderId: 'notes',
        });
        expect(target.selected).toBeUndefined();
    });

    describe('in the Personal Space', () => {
        const device = (folders?: { id: string; path: string }[]): DaemonMachineChoice => {
            const data = createFixtureData();
            return {
                daemonId: 'device-2',
                name: 'Device 2',
                isLocal: false,
                online: true,
                linked: Boolean(folders),
                status: 'connected',
                ...(folders && {
                    binding: {
                        daemonId: 'device-2',
                        isLocal: false,
                        status: 'connected',
                        transport: new FixtureTransport({ data }),
                        project: { ...data.projects[0]!, folders },
                    },
                }),
            };
        };
        const catalog = [
            { id: 'personal', spaceId: 'space', name: 'Personal', git: null },
            { id: 'notes', spaceId: 'space', name: 'Notes', git: null },
            { id: 'site', spaceId: 'space', name: 'site', git: { url: 'https://example.test/site.git' } },
        ];
        const source = { sourceFolders: [{ id: 'local-notes', path: '/work/Notes' }], sourceFolderId: 'local-notes' };

        it('offers a folder without a repository on a device that has nothing of the Space yet', () => {
            const target = draftDeviceTarget({ choice: device(), catalog, ...source, isPersonal: true });
            expect(target.selected?.id).toBe('notes');
            expect([...target.noGitIds]).toEqual([]);
        });

        it('uses the personal folder of the device for a folder without a repository it does not have', () => {
            const choice = device([{ id: 'main', path: '/home/max/Clowdy/Personal' }]);
            const target = draftDeviceTarget({ choice, catalog, ...source, isPersonal: true });
            expect(target.selected?.id).toBe('main');
            expect(target.folders.map(folder => folder.id)).toEqual(['main', 'site']);
        });

        it('keeps such a folder closed in any other Space', () => {
            const target = draftDeviceTarget({ choice: device(), catalog, ...source });
            expect([...target.noGitIds]).toEqual(['personal', 'notes']);
        });
    });
});
