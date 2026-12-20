// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { backends } from './backendsStore';
import { SharedPreferences } from './SharedPreferences';
import { CLOUD_IN, LOCAL, mockBackends, TEAM_BACKEND } from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('SharedPreferences web administration', () => {
    let cleanup = () => {};

    afterEach(() => {
        cleanup();
        document.body.innerHTML = '';
    });

    it('renders one Manage Space button with an external icon and opens the Space page', async () => {
        const space = { id: 'space_1', name: 'Website', teamId: 'team_1' };
        const bridge = mockBackends([LOCAL, CLOUD_IN]);
        const started = backends.start(bridge);
        await started.loaded;

        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        cleanup = () => {
            act(() => root.unmount());
            container.remove();
            started.stop();
        };

        await act(async () => root.render(<SharedPreferences choice={{ connection: CLOUD_IN, space }} />));

        const buttons = [...container.querySelectorAll('button')];
        expect(buttons).toHaveLength(1);
        expect(buttons[0]?.textContent).toBe('Manage Space');
        expect(buttons[0]?.querySelector('svg')).not.toBeNull();
        expect(container.textContent).not.toContain('Manage Organization');
        expect(container.textContent).not.toContain('Your preferences');
        expect(container.textContent).not.toContain('Organization policy');

        await act(async () => buttons[0]!.click());
        expect(bridge.openAdministration).toHaveBeenCalledWith(CLOUD_IN.id, {
            organizationId: 'team_1',
            spaceId: 'space_1',
        });
    });

    it('renders nothing for local or SSH backends', async () => {
        const space = { id: 'space_1', name: 'Website', teamId: 'team_1' };
        const ssh = {
            ...TEAM_BACKEND,
            id: 'ssh_backend',
            ssh: { environmentId: 'env_1', host: 'example.com', user: 'max', port: 22 },
        };
        const bridge = mockBackends([LOCAL, ssh]);
        const started = backends.start(bridge);
        await started.loaded;

        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        cleanup = () => {
            act(() => root.unmount());
            container.remove();
            started.stop();
        };

        await act(async () => root.render(<SharedPreferences choice={{ connection: LOCAL, space }} />));
        expect(container.textContent).toBe('');

        await act(async () => root.render(<SharedPreferences choice={{ connection: ssh, space }} />));
        expect(container.textContent).toBe('');
    });
});
