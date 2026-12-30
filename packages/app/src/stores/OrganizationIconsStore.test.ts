// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../daemon/config';
import { Backends } from '../features/backends/backendsStore';
import { CLOUD_IN, mockBackends, ok } from '../features/backends/testing';
import { OrganizationIcon } from '../shared/OrganizationIcon';
import { RootStoreProvider, useOrganizationIcon } from './hooks';
import { OrganizationIconsStore } from './OrganizationIconsStore';
import { RootStore } from './RootStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let made = 0;
const revoked: string[] = [];

beforeEach(() => {
    made = 0;
    revoked.length = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:org-icon-${++made}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => void revoked.push(url));
});

afterEach(() => vi.restoreAllMocks());

describe('OrganizationIconsStore', () => {
    it('fetches and caches a blob URL per connection, organization, and version', async () => {
        const read = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
        const store = new OrganizationIconsStore(read, []);

        expect(store.src('cloud', 'org_1', '100')).toBeUndefined();

        await Promise.all([store.load('cloud', 'org_1', '100'), store.load('cloud', 'org_1', '100')]);
        await store.load('cloud', 'org_1', '100');

        expect(read).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledWith('cloud', 'org_1');
        expect(store.src('cloud', 'org_1', '100')).toBe('blob:org-icon-1');
        expect(store.src('cloud', 'org_1', '200')).toBeUndefined();
    });

    it('caches missing icons as null and retries after transient read errors', async () => {
        const read = vi
            .fn<(connectionId: string, teamId: string) => Promise<Blob | undefined>>()
            .mockRejectedValueOnce(new Error('network'))
            .mockResolvedValue(undefined);
        const store = new OrganizationIconsStore(read, []);

        await store.load('cloud', 'org_1', '100');
        expect(store.cachedIcon('cloud', 'org_1', '100')).toBeUndefined();

        await store.load('cloud', 'org_1', '100');
        expect(read).toHaveBeenCalledTimes(2);
        expect(store.cachedIcon('cloud', 'org_1', '100')).toBeNull();
        expect(store.src('cloud', 'org_1', '100')).toBeUndefined();

        // Cached 404 is not fetched again for the same version.
        await store.load('cloud', 'org_1', '100');
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('revokes the previous blob URL when version changes, on clear, and on dispose', async () => {
        const store = new OrganizationIconsStore(async () => new Blob(['png'], { type: 'image/png' }));

        await store.load('cloud', 'org_1', '100');
        expect(store.src('cloud', 'org_1', '100')).toBe('blob:org-icon-1');

        await store.load('cloud', 'org_1', '200');
        expect(store.src('cloud', 'org_1', '200')).toBe('blob:org-icon-2');
        expect(revoked).toEqual(['blob:org-icon-1']);

        store.clear('cloud', 'org_1');
        expect(store.src('cloud', 'org_1', '200')).toBeUndefined();
        expect(revoked).toEqual(['blob:org-icon-1', 'blob:org-icon-2']);

        await store.load('cloud', 'org_2', '300');
        store.dispose();
        expect(store.src('cloud', 'org_2', '300')).toBeUndefined();
        expect(revoked).toEqual(['blob:org-icon-1', 'blob:org-icon-2', 'blob:org-icon-3']);
    });

    it('discards out-of-order responses when a newer version finishes first', async () => {
        let resolveFirst: (blob: Blob) => void = () => undefined;
        const read = vi
            .fn<(connectionId: string, teamId: string) => Promise<Blob | undefined>>()
            .mockImplementationOnce(
                () =>
                    new Promise(resolve => {
                        resolveFirst = resolve;
                    })
            )
            .mockResolvedValueOnce(new Blob(['v2'], { type: 'image/png' }));
        const store = new OrganizationIconsStore(read, []);

        const first = store.load('cloud', 'org_1', '100');
        await store.load('cloud', 'org_1', '200');
        resolveFirst(new Blob(['v1'], { type: 'image/png' }));
        await first;

        expect(store.src('cloud', 'org_1', '200')).toBe('blob:org-icon-1');
        expect(revoked).toEqual(['blob:org-icon-2']);
    });

    it('rejects a stale same-key read after clear and restart', async () => {
        let resolveFirst: (blob: Blob) => void = () => undefined;
        let resolveSecond: (blob: Blob) => void = () => undefined;
        const read = vi
            .fn<(connectionId: string, teamId: string) => Promise<Blob | undefined>>()
            .mockImplementationOnce(
                () =>
                    new Promise(resolve => {
                        resolveFirst = resolve;
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise(resolve => {
                        resolveSecond = resolve;
                    })
            );
        const store = new OrganizationIconsStore(read, []);

        const first = store.load('cloud', 'org_1', '100');
        store.clear('cloud', 'org_1');
        const second = store.load('cloud', 'org_1', '100');

        resolveFirst(new Blob(['stale'], { type: 'image/png' }));
        await first;
        expect(store.src('cloud', 'org_1', '100')).toBeUndefined();
        expect(revoked).toEqual(['blob:org-icon-1']);

        resolveSecond(new Blob(['fresh'], { type: 'image/png' }));
        await second;
        expect(store.src('cloud', 'org_1', '100')).toBe('blob:org-icon-2');
    });

    it('automatically retries transient read failures with bounded backoff', async () => {
        const read = vi
            .fn<(connectionId: string, teamId: string) => Promise<Blob | undefined>>()
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(new Blob(['recovered'], { type: 'image/png' }));
        const store = new OrganizationIconsStore(read, [10]);

        await store.load('cloud', 'org_1', '100');
        expect(store.src('cloud', 'org_1', '100')).toBeUndefined();

        await vi.waitFor(() => {
            expect(store.src('cloud', 'org_1', '100')).toBe('blob:org-icon-1');
        });
        expect(read).toHaveBeenCalledTimes(2);
        store.dispose();
    });
});

describe('OrganizationIcon and useOrganizationIcon', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
    });

    afterEach(() => {
        act(() => reactRoot.unmount());
        container.remove();
        document.body.innerHTML = '';
    });

    it('renders User for Personal, colored initial square for team orgs without icon, and works without RootStoreProvider', () => {
        act(() => {
            reactRoot.render(
                createElement(
                    Fragment,
                    null,
                    createElement(OrganizationIcon, {
                        organization: { id: 'org_p', name: 'Personal', personal: true, iconUpdatedAt: 1 },
                    }),
                    createElement(OrganizationIcon, {
                        organization: { id: 'org_1', name: 'Acme', personal: false },
                        size: 20,
                    })
                )
            );
        });

        // Personal always renders the User SVG icon, never an initial square or image.
        expect(container.querySelectorAll('svg')).toHaveLength(1);
        expect(container.querySelector('img')).toBeNull();

        const initial = container.querySelector<HTMLElement>('[data-initial="A"]');
        expect(initial).not.toBeNull();
        expect(initial?.style.backgroundColor).toContain('hsl(');
        expect(initial?.style.width).toBe('1.25rem');
        expect(initial?.style.fontSize).toBe('0.78125rem');
    });

    it('fetches an uploaded organization favicon through RootStore and clears it when iconUpdatedAt becomes null', async () => {
        const backends = new Backends();
        const bridge = mockBackends([CLOUD_IN], {
            'GET /v1/organizations': ok([
                { id: 'org_1', shortId: 'org1', name: 'Acme', role: 'admin', iconUpdatedAt: 500 },
            ]),
            'GET /v1/spaces': ok([]),
        });
        bridge.readBinary.mockResolvedValue({
            ok: true,
            status: 200,
            mediaType: 'image/png',
            bytes: new Uint8Array([137, 80, 78, 71]).buffer,
        });
        const started = backends.start(bridge);
        await started.loaded;
        const root = new RootStore(createUnavailableTransport('Unavailable', false), { backends });
        await root.refreshSharedSpaces(true);

        try {
            let hookSrc: string | undefined;
            const Probe = observer(function Probe({ iconUpdatedAt }: { iconUpdatedAt: number | null }) {
                const org = { id: 'org_1', name: 'Acme', personal: false, iconUpdatedAt };
                hookSrc = useOrganizationIcon(org);
                return createElement(OrganizationIcon, { organization: org, size: 16 });
            });

            await act(async () => {
                reactRoot.render(
                    createElement(RootStoreProvider, { value: root }, createElement(Probe, { iconUpdatedAt: 500 }))
                );
            });

            await vi.waitFor(() => {
                expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:org-icon-1');
                expect(hookSrc).toBe('blob:org-icon-1');
            });
            expect(bridge.readBinary).toHaveBeenCalledWith({
                connectionId: CLOUD_IN.id,
                method: 'GET',
                path: '/v1/organizations/org_1/icon',
            });

            await act(async () => {
                reactRoot.render(
                    createElement(RootStoreProvider, { value: root }, createElement(Probe, { iconUpdatedAt: null }))
                );
            });

            expect(container.querySelector('img')).toBeNull();
            expect(container.querySelector('[data-initial="A"]')).not.toBeNull();
            expect(revoked).toContain('blob:org-icon-1');

            // Fresh directory records without iconUpdatedAt clear stale iconUpdatedAt on RootStore.
            await act(async () => {
                root.recordDirectoryOrganizations(CLOUD_IN.backendId!, [
                    { id: 'org_1', shortId: 'org1', name: 'Acme', role: 'admin' },
                ]);
            });
            expect(root.organizations.find(org => org.id === 'org_1')?.iconUpdatedAt).toBeUndefined();
        } finally {
            root.dispose();
            started.stop();
        }
    });
});
