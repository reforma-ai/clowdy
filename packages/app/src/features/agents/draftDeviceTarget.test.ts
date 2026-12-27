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
});
