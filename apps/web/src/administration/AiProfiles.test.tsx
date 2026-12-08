import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { AiProfiles } from './AiProfiles';

const session = { backendId: 'backend', userId: 'user', csrf: 'csrf', expiresAt: 1 };
let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});
async function mount(component: React.ReactNode) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(component));
    return host;
}
async function click(host: HTMLElement, name: string) {
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === name);
    expect(button).toBeDefined();
    await act(async () => button!.click());
}
async function type(host: HTMLElement, label: string, value: string) {
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}
const profile = {
    id: 'ai_00000000-0000-0000-0000-000000000000',
    name: 'Writer',
    role: 'Marketing',
    instructions: 'Draft copy',
};
it('saves profile edits and archive with the stable ID in the exact Space', async () => {
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        if (init.method !== 'POST') return Response.json([profile]);
        const body = JSON.parse(init.body as string);
        writes.push(body);
        return Response.json(body.profile);
    });
    const host = await mount(
        <AiProfiles spaceId="space-a" admin archived={false} session={session} refresh={() => {}} />
    );
    await act(async () => host.querySelector<HTMLElement>('[role="row"]')!.click());
    await type(host, 'AI member name', 'Editor');
    await click(host, 'Save AI member');
    await act(async () => host.querySelector<HTMLElement>('[role="row"]')!.click());
    await click(host, 'Archive AI member');
    expect(writes).toEqual([
        { spaceId: 'space-a', profile: { ...profile, name: 'Editor' } },
        { spaceId: 'space-a', profile: { ...profile, name: 'Editor', archived: true } },
    ]);
});
it.each([
    ['ordinary members', false, false, 'Only Organization administrators can change them.'],
    ['administrators of an archived Space', true, true, 'Restore this Space to change them.'],
])('lets %s read a profile as text with no way to change it', async (_who, admin, archived, reason) => {
    const writes: string[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init?.method === 'POST') writes.push(path);
        return Response.json([{ ...profile, instructions: 'Draft copy\nKeep it short' }]);
    });
    const host = await mount(
        <AiProfiles spaceId="space-a" admin={admin} archived={archived} session={session} refresh={() => {}} />
    );
    await act(async () => host.querySelector<HTMLElement>('[role="row"]')!.click());
    const details = [...host.querySelectorAll('dt')].map(term => [term.textContent, term.nextSibling?.textContent]);
    const buttons = [...host.querySelectorAll('button')].map(button => button.textContent);
    expect({
        details,
        fields: host.querySelectorAll('input,textarea').length,
        reason: host.textContent?.includes(reason),
        buttons,
        writes,
    }).toEqual({
        details: [
            ['Role', 'Marketing'],
            ['Instructions', 'Draft copy\nKeep it short'],
        ],
        fields: 0,
        reason: true,
        buttons: ['Close'],
        writes: [],
    });
});
it('locks editing after a refused save until access is refreshed', async () => {
    const refresh = vi.fn();
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) =>
        init.method === 'POST' ? new Response(null, { status: 403 }) : Response.json([profile])
    );
    const host = await mount(
        <AiProfiles spaceId="space-a" admin archived={false} session={session} refresh={refresh} />
    );
    await act(async () => host.querySelector<HTMLElement>('[role="row"]')!.click());
    await click(host, 'Save AI member');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.querySelector('input')).toBeNull();
    await click(host, 'Refresh access');
    expect(refresh).toHaveBeenCalledOnce();
});
