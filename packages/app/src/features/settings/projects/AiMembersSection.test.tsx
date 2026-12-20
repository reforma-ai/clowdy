// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { backends } from '../../backends/backendsStore';
import { mockBackends, ok, refused, TEAM_BACKEND } from '../../backends/testing';
import { SharedAiMembers } from './AiMembersSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('refreshes shared profiles and disables management after an Organization role change, clearing revoked data', async () => {
    vi.useFakeTimers();
    let admin = true;
    let revoked = false;
    let profile = { id: 'ai_marketing', name: 'Maya', role: 'Marketing', instructions: 'Draft campaigns' };
    const bridge = mockBackends([TEAM_BACKEND], {
        'GET /v1/spaces/space/ai-members': () =>
            revoked ? refused('forbidden', 'Access revoked', 403) : ok([profile]),
        'GET /v1/spaces/space/settings/resolved': () => ok({ canEditPolicy: admin }),
    });
    const started = backends.start(bridge);
    await started.loaded;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<SharedAiMembers connection={TEAM_BACKEND} spaceId="space" />));
        expect(container.querySelectorAll('button:disabled')).toHaveLength(0);
        expect(container.textContent).toContain(profile.name);

        admin = false;
        profile = { ...profile, name: 'Updated profile', role: 'Research', instructions: 'Use the updated brief' };
        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(container.textContent).toContain(profile.name);
        expect(container.textContent).toContain(profile.role);
        expect(container.textContent).not.toContain('Maya');
        expect(container.querySelectorAll('button:disabled')).toHaveLength(2);

        revoked = true;
        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(container.textContent).not.toContain(profile.name);
        expect(container.querySelectorAll('button')).toHaveLength(0);
        expect(bridge.request.mock.calls.filter(([request]) => request.method === 'POST')).toEqual([]);
    } finally {
        act(() => root.unmount());
        container.remove();
        started.stop();
        vi.useRealTimers();
    }
});
