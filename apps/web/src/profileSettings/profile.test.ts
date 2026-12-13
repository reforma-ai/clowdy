import { afterEach, expect, it, vi } from 'vitest';

import { prepareAvatar, saveProfile } from './profile';

afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
});
it('sends profile changes with the current origin proof and CSRF token', async () => {
    localStorage.setItem('clowdy-session-proof', 'origin-proof');
    let request: RequestInit | undefined;
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        request = init;
        return Response.json({ id: 'me', name: 'Alex', email: null, avatar: { kind: 'gaze' } });
    });
    const result = await saveProfile({ name: 'Alex', avatar: { kind: 'gaze' } }, 'csrf-token');
    expect({ name: result.name, headers: request?.headers, body: request?.body, mode: request?.mode }).toEqual({
        name: 'Alex',
        headers: {
            'Accept-Language': 'en',
            'x-clowdy-proof': 'origin-proof',
            'Content-Type': 'application/json',
            'x-clowdy-csrf': 'csrf-token',
        },
        body: '{"name":"Alex","avatar":{"kind":"gaze"}}',
        mode: 'same-origin',
    });
});
it('rejects unsupported image formats before decoding', async () => {
    await expect(prepareAvatar(new File(['svg'], 'photo.svg', { type: 'image/svg+xml' }))).rejects.toThrow();
});
