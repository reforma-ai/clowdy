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
it('allows ordinary members to inspect instructions without editing', async () => {
    vi.stubGlobal('fetch', async () => Response.json([profile]));
    const host = await mount(
        <AiProfiles spaceId="space-a" admin={false} archived={false} session={session} refresh={() => {}} />
    );
    await act(async () => host.querySelector<HTMLElement>('[role="row"]')!.click());
    expect({
        instructions: host.querySelector('textarea')?.value,
        editable: [...host.querySelectorAll('input,textarea')].some(input => !(input as HTMLInputElement).disabled),
    }).toEqual({ instructions: 'Draft copy', editable: false });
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
