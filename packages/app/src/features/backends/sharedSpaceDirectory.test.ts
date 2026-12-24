import { expect, it } from 'vitest';

import { Backends } from './backendsStore';
import { readSharedSpaces } from './sharedSpaceDirectory';
import { CLOUD_IN, mockBackends, ok, TEAM_BACKEND } from './testing';

it('keeps same-named Spaces on different backends separate and excludes linked Spaces', async () => {
    const store = new Backends();
    const bridge = mockBackends([CLOUD_IN, TEAM_BACKEND], {
        'GET /v1/spaces': ok([
            { id: 'space_site', name: 'Website', teamId: 'team_1' },
            { id: 'space_archived', name: 'Website', teamId: 'team_2', archivedAt: 100 },
        ]),
    });
    const started = store.start(bridge);
    await started.loaded;
    store.worker = {
        memberships: [],
        links: [{ projectId: 'local_project', backendId: CLOUD_IN.backendId!, spaceId: 'space_site' }],
    };
    try {
        const result = await readSharedSpaces(store);
        expect(result.spaces.map(item => [item.connection.id, item.space.id])).toEqual([['team', 'space_site']]);
    } finally {
        started.stop();
    }
});
