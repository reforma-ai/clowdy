import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';

import {
    type SpaceIconSpec,
    spaceIconCacheKey,
    spaceIconCacheKeys,
    spaceIconHue,
    spaceIconInitial,
    syncMobileSpaceIcons,
} from './spaceIconCache';

import type { RootStore } from '@clowdy/app/stores';

describe('spaceIconCache helpers', () => {
    it('builds consistent keys across daemon bindings and UI project IDs', () => {
        expect(spaceIconCacheKey('m1', 'prj_1')).toBe('m1\0prj_1');
        expect(spaceIconCacheKey(undefined, 'prj_1')).toBe('\0prj_1');
        expect(
            spaceIconCacheKeys({ id: '["conn","b1","t1","spc_1"]' }, [
                { machineId: 'm1', project: { id: 'prj_a' } },
                { machineId: 'm2', project: { id: 'prj_b' } },
                { project: { id: 'prj_ssh' } },
            ])
        ).toEqual(['m1\0prj_a', '\0prj_a', 'm2\0prj_b', '\0prj_b', '\0prj_ssh', '\0["conn","b1","t1","spc_1"]']);
    });

    it('matches ProjectIcon hue hashing and initial extraction', () => {
        const expectedHash = (key: string) => {
            let hash = 0;
            for (const char of key) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
            return hash % 360;
        };
        expect(spaceIconHue('  Reforma  ')).toBe(expectedHash('Reforma'));
        expect(spaceIconHue('Reforma', 'backend-1')).toBe(expectedHash('Reforma:backend-1'));
        expect(spaceIconInitial('  clowdy ')).toBe('C');
        expect(spaceIconInitial('🚀 rocket')).toBe('🚀');
        expect(spaceIconInitial('   ')).toBe('?');
    });
});

describe('syncMobileSpaceIcons', () => {
    it('eagerly triggers icon loads, caches rendered PNGs, and deduplicates unchanged icons', async () => {
        const load = vi.fn();
        const loadExternal = vi.fn();
        const cacheSpaceIcon = vi.fn(async () => undefined);
        const render = vi.fn(async (spec: SpaceIconSpec) => `png:${JSON.stringify(spec)}`);

        const foundMap = observable.map<string, string | null | undefined>();
        const projects = observable.array([
            { id: 'prj_local', name: 'clowdy', personal: false, folders: [{ path: '/work/clowdy' }], settings: {} },
            { id: 'prj_personal', name: 'Personal', personal: true, folders: [], settings: {} },
            {
                id: '["c1","b1","t1","spc_1"]',
                name: 'Reforma',
                personal: false,
                folders: [],
                settings: {},
            },
        ]);

        const root = {
            get allNavigationProjects() {
                return projects;
            },
            allSharedSpaces: [
                {
                    connection: { id: 'c1', backendId: 'b1' },
                    space: { id: 'spc_1', teamId: 't1' },
                },
            ],
            projectIcons: {
                wantsFound: (p: { folders: unknown[]; personal: boolean }) => p.folders.length > 0 && !p.personal,
                externalCacheKey: (p: { id: string }) =>
                    p.id === '["c1","b1","t1","spc_1"]' ? 'backend:spc_1:1' : undefined,
                foundIcon: (p: { id: string }) => foundMap.get(p.id),
                src: (p: { id: string }) => foundMap.get(p.id) ?? undefined,
                load,
                loadExternal,
            },
            projectBindings: (id: string) =>
                id === 'prj_local'
                    ? [{ machineId: 'm1', project: { id: 'prj_local' } }]
                    : id === '["c1","b1","t1","spc_1"]'
                      ? [{ machineId: 'm1', project: { id: 'prj_reforma' } }]
                      : [{ machineId: 'm1', project: { id: 'prj_personal' } }],
        } as unknown as RootStore;

        const stop = syncMobileSpaceIcons(root, { native: { cacheSpaceIcon }, render });

        await vi.waitFor(() => expect(cacheSpaceIcon).toHaveBeenCalledTimes(3));
        expect(load).toHaveBeenCalledWith('prj_local', '/work/clowdy');
        expect(loadExternal).toHaveBeenCalledWith('["c1","b1","t1","spc_1"]', 'backend:spc_1:1');
        expect(cacheSpaceIcon).toHaveBeenCalledWith({
            keys: ['m1\0prj_personal', '\0prj_personal'],
            pngBase64: 'png:{"kind":"personal"}',
        });

        // Once the Reforma icon finishes loading, only its keys re-sync with the real image.
        cacheSpaceIcon.mockClear();
        runInAction(() => foundMap.set('["c1","b1","t1","spc_1"]', 'blob:reforma-icon'));
        await vi.waitFor(() => expect(cacheSpaceIcon).toHaveBeenCalledTimes(1));
        expect(cacheSpaceIcon).toHaveBeenCalledWith({
            keys: ['m1\0prj_reforma', '\0prj_reforma', '\0["c1","b1","t1","spc_1"]'],
            pngBase64: 'png:{"kind":"image","src":"blob:reforma-icon"}',
        });

        stop();
    });

    it('swallows native plugin errors quietly for older mobile shells', async () => {
        const cacheSpaceIcon = vi.fn(async () => {
            throw new Error('UNIMPLEMENTED');
        });
        const root = {
            allNavigationProjects: [{ id: 'p1', name: 'App', personal: false, folders: [], settings: {} }],
            allSharedSpaces: [],
            projectIcons: { src: () => undefined },
            projectBindings: () => [{ machineId: 'm1', project: { id: 'p1' } }],
        } as unknown as RootStore;

        const stop = syncMobileSpaceIcons(root, {
            native: { cacheSpaceIcon },
            render: async () => 'AAAA',
        });
        await vi.waitFor(() => expect(cacheSpaceIcon).toHaveBeenCalledTimes(1));
        stop();
    });

    it('rewrites A after an in-flight B write when an icon reverts A -> B -> A', async () => {
        let resolveBWrite: (() => void) | undefined;
        const writes: string[] = [];
        const cacheSpaceIcon = vi.fn(async ({ pngBase64 }: { keys: string[]; pngBase64: string }) => {
            writes.push(pngBase64);
            if (pngBase64 === 'img:B') {
                await new Promise<void>(resolve => {
                    resolveBWrite = resolve;
                });
            }
        });
        const iconSrc = observable.box<string | undefined>('A');
        const root = {
            allNavigationProjects: [{ id: 'p1', name: 'App', personal: false, folders: [], settings: {} }],
            allSharedSpaces: [],
            projectIcons: { src: () => iconSrc.get() },
            projectBindings: () => [{ machineId: 'm1', project: { id: 'p1' } }],
        } as unknown as RootStore;

        const stop = syncMobileSpaceIcons(root, {
            native: { cacheSpaceIcon },
            render: async spec => (spec.kind === 'image' ? `img:${spec.src}` : 'fallback'),
        });

        await vi.waitFor(() => expect(writes).toEqual(['img:A']));
        runInAction(() => iconSrc.set('B'));
        await vi.waitFor(() => expect(resolveBWrite).toBeDefined());

        // Revert back to A while B's native disk write is still in flight.
        runInAction(() => iconSrc.set('A'));
        await new Promise(resolve => setTimeout(resolve, 150));
        resolveBWrite!();

        await vi.waitFor(() => expect(writes).toEqual(['img:A', 'img:B', 'img:A']));
        stop();
    });

    it('splits groups larger than 50 keys into native-sized batches', async () => {
        const calls: number[] = [];
        const cacheSpaceIcon = vi.fn(async ({ keys }: { keys: string[]; pngBase64: string }) => {
            calls.push(keys.length);
        });
        const bindings = Array.from({ length: 65 }, (_, index) => ({
            machineId: `m${index}`,
            project: { id: 'p1' },
        }));
        const root = {
            allNavigationProjects: [{ id: 'p1', name: 'App', personal: false, folders: [], settings: {} }],
            allSharedSpaces: [],
            projectIcons: { src: () => undefined },
            projectBindings: () => bindings,
        } as unknown as RootStore;

        const stop = syncMobileSpaceIcons(root, {
            native: { cacheSpaceIcon },
            render: async () => 'AAAA',
        });

        // 65 machine keys + 1 fallback key = 66 total keys -> [50, 16]
        await vi.waitFor(() => expect(calls).toEqual([50, 16]));
        stop();
    });
});
