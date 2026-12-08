// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { buttonNamed, press, settle, type, watching } from '../remote/testing';
import { Backends, backends } from './backendsStore';
import { fixtureBackends } from './fixtureBackends';
import { readSharedSpaces, SharedSpaces } from './SharedSpaces';
import { LOCAL, mockBackends, mockDaemon, ok, TEAM_BACKEND } from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('opens a backend-only Space and displays its existing tasks without selecting a local project', async () => {
    const daemon = mockDaemon({ memberships: [], links: [] });
    const started = backends.start(fixtureBackends(), daemon.transport);
    await started.loaded;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const Page = watching(SharedSpaces);

    try {
        await act(async () => root.render(<Page transport={daemon.transport} />));
        await settle();
        const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.includes('Website')
        )!;
        await press(option);
        await settle();
        expect(container.textContent).toContain('WEB-1');
        expect(container.textContent).toContain('WEB-2');
        expect(container.textContent).not.toContain('Start in new chat');
        expect(container.textContent).not.toContain('Terminal');
        const task = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.includes('WEB-1')
        )!;
        await press(task);
        await settle();
        await type(container.querySelector<HTMLInputElement>('input[aria-label="Task title"]')!, 'Updated title');
        await press(buttonNamed(container, 'Rename task'));
        await settle();
        expect(container.textContent).toContain('Updated title');
    } finally {
        act(() => root.unmount());
        container.remove();
        started.stop();
    }
});

it('keeps same-named Spaces on different backends separate and excludes linked Spaces', async () => {
    const store = new Backends();
    const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
        'GET /v1/spaces': ok([{ id: 'space_site', name: 'Website', teamId: 'team_1' }]),
    });
    const started = store.start(bridge);
    await started.loaded;
    store.worker = {
        memberships: [],
        links: [{ projectId: 'local_project', backendId: LOCAL.backendId!, spaceId: 'space_site' }],
    };
    try {
        const result = await readSharedSpaces(store);
        expect(result.spaces.map(item => [item.connection.id, item.space.id])).toEqual([['team', 'space_site']]);
    } finally {
        started.stop();
    }
});
