import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { Policy } from './Policy';
import { SpacePage, Spaces } from './Spaces';

const session = { backendId: 'backend', userId: 'user', csrf: 'csrf', expiresAt: 1 };
const space = { id: 'space-a', teamId: 'org-a', name: 'Same name', createdAt: 1 };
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
/** A button's name as it reads now: the label `ConfirmButton` keeps hidden for its other state does not count. */
function visibleName(element: Element) {
    const copy = element.cloneNode(true) as Element;
    for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
    return copy.textContent;
}
async function click(host: HTMLElement, name: string) {
    const button = [...host.querySelectorAll('button')].find(item => visibleName(item) === name);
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
it('creates in the current Organization using only a name', async () => {
    const writes: unknown[] = [];
    const open = vi.fn();
    const refresh = vi.fn();
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        writes.push(JSON.parse(init.body as string));
        return Response.json(space);
    });
    const host = await mount(
        <Spaces teamId="org-a" spaces={[]} admin session={session} open={open} refresh={refresh} />
    );
    await type(host, 'New Space name', ' New Space ');
    await click(host, 'Create Space');
    expect({ writes, destination: open.mock.calls, refresh: refresh.mock.calls.length }).toEqual({
        writes: [{ teamId: 'org-a', name: 'New Space' }],
        destination: [['space-a']],
        refresh: 1,
    });
});
it('does not navigate to an old Organization after a pending create resolves', async () => {
    let resolve!: (response: Response) => void;
    vi.stubGlobal(
        'fetch',
        () =>
            new Promise<Response>(done => {
                resolve = done;
            })
    );
    const open = vi.fn();
    const refresh = vi.fn();
    const host = await mount(
        <Spaces teamId="org-a" spaces={[]} admin session={session} open={open} refresh={refresh} />
    );
    await type(host, 'New Space name', 'Space');
    await click(host, 'Create Space');
    dispose();
    dispose = () => {};
    await act(async () => resolve(Response.json(space)));
    expect({ destination: open.mock.calls, refresh: refresh.mock.calls }).toEqual({ destination: [], refresh: [] });
});
it('requires archive confirmation and targets stable Space and Organization IDs', async () => {
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        if (init.method === 'POST') writes.push(JSON.parse(init.body as string));
        if (_path.startsWith('/auth/ai-members')) return Response.json([]);
        return Response.json(
            init.method === 'POST'
                ? { ...space, archivedAt: 1 }
                : { space: { values: {}, revision: 0 }, values: {}, sources: {} }
        );
    });
    const host = await mount(<SpacePage space={space} admin session={session} refresh={() => {}} />);
    await click(host, 'Archive Space');
    expect(writes).toEqual([]);
    await click(host, 'Confirm archive');
    expect(writes).toEqual([{ teamId: 'org-a', spaceId: 'space-a', archived: true }]);
});
it('hides lifecycle writes from ordinary members and keeps archived settings read only', async () => {
    const writes: string[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST') writes.push(path);
        if (path.startsWith('/auth/ai-members')) return Response.json([]);
        return Response.json({
            space: { values: {}, revision: 0 },
            values: { branchPrefix: 'org-prefix' },
            sources: { branchPrefix: 'team' },
        });
    });
    const host = await mount(
        <SpacePage space={{ ...space, archivedAt: 1 }} admin={false} session={session} refresh={() => {}} />
    );
    expect({
        buttons: [...host.querySelectorAll('button')].filter(button => !button.disabled).length,
        editable: [...host.querySelectorAll('input')].some(input => !input.disabled),
        writes,
    }).toEqual({ buttons: 0, editable: false, writes: [] });
});
it('stores personal preferences through the existing account document with its revision', async () => {
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST') writes.push({ path, body: JSON.parse(init.body as string) });
        return Response.json({ values: {}, revision: 4 });
    });
    const host = await mount(<Policy personal admin session={session} unavailable={() => {}} />);
    await click(host, 'Save settings');
    expect(writes).toEqual([{ path: '/auth/preferences', body: { values: {}, revision: 4 } }]);
});
