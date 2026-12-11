import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { CreateOrganization } from './CreateOrganization';

let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});
it.each([true, false])('creation returns the short organization ID or keeps its error visible: %s', async success => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const created = vi.fn();
    vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
            success
                ? Response.json({ id: 'real-created-id', shortId: 'new123' })
                : Response.json({ message: 'Creation denied' }, { status: 403 })
        )
    );
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () =>
        root.render(
            <CreateOrganization
                session={{ backendId: 'backend', userId: 'person', csrf: 'csrf', expiresAt: 1 }}
                created={created}
            />
        )
    );
    await act(async () =>
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    );
    if (success) expect(created).toHaveBeenCalledWith('new123');
    else {
        expect(created).not.toHaveBeenCalled();
        expect(host.querySelector('[role="alert"]')?.textContent).toBe('Creation denied');
    }
});
