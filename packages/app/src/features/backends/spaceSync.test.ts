import { describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { Backends } from './backendsStore';
import { isPortableGitUrl, portableGitUrl, resolveBackendFolderId, syncLocalSpaceFolders } from './spaceSync';
import { mockBackends, mockDaemon, ok, TEAM_BACKEND } from './testing';

import type { BackendFolder } from '@clowdy/protocol';

describe('spaceSync', () => {
    it('accepts only portable HTTPS/SSH git URLs without embedded credentials', () => {
        expect(isPortableGitUrl('https://github.com/reforma-ai/clowdy.git')).toBe(true);
        expect(isPortableGitUrl('ssh://git@github.com:22/reforma-ai/clowdy.git')).toBe(true);
        expect(isPortableGitUrl('git@github.com:reforma-ai/clowdy.git')).toBe(true);
        expect(isPortableGitUrl('https://user:secret@github.com/org/repo.git')).toBe(false);
        expect(isPortableGitUrl('/Users/max/work/clowdy')).toBe(false);
        expect(portableGitUrl('git@github.com:acme/app.git')).toBe('git@github.com:acme/app.git');
        expect(portableGitUrl('/local/path')).toBeNull();
        expect(portableGitUrl('https://user:secret@github.com/org/repo.git')).toBe('https://github.com/org/repo.git');
        expect(portableGitUrl('https://token@github.com/org/repo.git')).toBe('https://github.com/org/repo.git');
    });

    it('resolves local folder IDs to backend folder IDs by git URL first and then name', () => {
        const backendFolders: BackendFolder[] = [
            { id: 'bf_web', spaceId: 's_team', name: 'web-renamed', git: { url: 'git@github.com:acme/web.git' } },
            { id: 'bf_api', spaceId: 's_team', name: 'api', git: null },
        ];
        const localFolders = [
            { id: 'fld_1', path: '/src/web' },
            { id: 'fld_2', path: '/src/api' },
        ];
        const urls = new Map<string, string | null>([
            ['fld_1', 'git@github.com:acme/web.git'],
            ['fld_2', null],
        ]);

        expect(resolveBackendFolderId(backendFolders, localFolders, 'fld_1', urls)).toBe('bf_web');
        expect(resolveBackendFolderId(backendFolders, localFolders, 'fld_2', urls)).toBe('bf_api');
        expect(resolveBackendFolderId(backendFolders, localFolders, 'bf_web', urls)).toBe('bf_web');
        expect(
            resolveBackendFolderId(backendFolders, localFolders, 'fld_1', urls, new Map([['/src/web', 'bf_api']]))
        ).toBe('bf_api');
    });

    it('publishes folders from the owning device without using this computer links or transport', async () => {
        const folders: BackendFolder[] = [];
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces/s_remote/folders': () => ok([...folders]),
            'POST /v1/spaces/s_remote/folders': req => {
                const body = req.body as { name: string; gitUrl: string };
                const folder = { id: 'bf_remote', spaceId: 's_remote', name: body.name, git: { url: body.gitUrl } };
                folders.push(folder);
                return ok(folder);
            },
        });
        const backends = new Backends();
        const { stop, loaded } = backends.start(bridge, undefined);
        await loaded;
        const transport = overrideTransport(new FixtureTransport(), {
            isLocal: false,
            discoverSpaceFolders: async () => ({ folders: [] }),
        });
        const link = { projectId: 'p_remote', backendId: TEAM_BACKEND.backendId!, spaceId: 's_remote' };
        try {
            await syncLocalSpaceFolders({
                backends,
                transport,
                linkOf: () => link,
                project: { id: 'p_remote', folders: [{ id: 'f_remote', path: '/srv/site' }] },
                folderRemoteUrls: new Map([['f_remote', 'git@github.com:acme/site.git']]),
            });
            expect(folders).toEqual([
                { id: 'bf_remote', spaceId: 's_remote', name: 'site', git: { url: 'git@github.com:acme/site.git' } },
            ]);
        } finally {
            stop();
        }
    });

    it('creates missing folders, updates changed git URLs, keeps what only the account has, and refreshes taskSource', async () => {
        const requests: Array<{ method: string; path: string; body?: unknown }> = [];
        const existing: BackendFolder[] = [
            { id: 'bf_web', spaceId: 's_team', name: 'web', git: null },
            { id: 'bf_old', spaceId: 's_team', name: 'legacy', git: null },
        ];
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces/s_team/folders': ok(existing),
            'POST /v1/spaces/s_team/folders': req => {
                requests.push({ method: req.method, path: req.path, body: req.body });
                const body = req.body as { name: string; gitUrl?: string | null };
                return ok({
                    id: `bf_${body.name}`,
                    name: body.name,
                    git: body.gitUrl ? { url: body.gitUrl } : null,
                });
            },
            'PATCH /v1/spaces/s_team/folders/bf_web': req => {
                requests.push({ method: req.method, path: req.path, body: req.body });
                const body = req.body as { name?: string; gitUrl?: string | null };
                return ok({ id: 'bf_web', name: body.name ?? 'web', git: body.gitUrl ? { url: body.gitUrl } : null });
            },
            'DELETE /v1/spaces/s_team/folders/bf_old': req => {
                requests.push({ method: req.method, path: req.path });
                return ok({ deleted: true });
            },
        });
        const daemon = mockDaemon({
            memberships: [
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'm_mac', pinnedCa: false },
            ],
            links: [{ projectId: 'p1', backendId: TEAM_BACKEND.backendId!, spaceId: 's_team' }],
        });
        Object.assign(daemon.transport, { isLocal: true, discoverSpaceFolders: async () => ({ folders: [] }) });
        const store = new Backends();
        const { stop, loaded } = store.start(bridge, daemon.transport);
        await loaded;
        await store.refreshWorker();

        const refreshSource = vi.fn();
        await syncLocalSpaceFolders({
            backends: store,
            project: {
                id: 'p1',
                folders: [
                    { id: 'fld_1', path: '/Users/max/work/web' },
                    { id: 'fld_2', path: '/Users/max/work/docs' },
                    { id: 'fld_gone', path: '/Users/max/work/gone' },
                    { id: 'fld_gone_renamed', path: '/Users/max/work/before' },
                ],
            },
            folderRemoteUrls: new Map<string, string | null>([
                ['fld_1', 'git@github.com:acme/web.git'],
                ['fld_2', null],
                ['fld_gone', null],
                ['fld_gone_renamed', null],
            ]),
            goneFolderIds: new Set(['fld_gone', 'fld_gone_renamed']),
            refreshSource,
        });

        expect(requests).toEqual([
            {
                method: 'PATCH',
                path: '/v1/spaces/s_team/folders/bf_web',
                body: { name: 'web', gitUrl: 'git@github.com:acme/web.git' },
            },
            {
                method: 'POST',
                path: '/v1/spaces/s_team/folders',
                body: { name: 'docs' },
            },
        ]);
        expect(refreshSource).toHaveBeenCalledTimes(1);
        stop();
    });

    it('never gives the Space the address of a clone when it has one, also when the folder is not linked', async () => {
        const url = 'https://git.example.com/acme/web.git';
        const previous = ['https://github.com/acme/web.git'];
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces/s_remote/folders': ok([
                { id: 'bf_web', spaceId: 's_remote', name: 'renamed', git: { url, previous } },
                { id: 'bf_api', spaceId: 's_remote', name: 'api', git: { url: 'https://github.com/acme/api.git' } },
            ]),
        });
        const backends = new Backends();
        const { stop, loaded } = backends.start(bridge, undefined);
        await loaded;
        const transport = overrideTransport(new FixtureTransport(), {
            discoverSpaceFolders: async () => ({ folders: [] }),
        });
        try {
            const synced = await syncLocalSpaceFolders({
                backends,
                transport,
                linkOf: () => ({ projectId: 'p1', backendId: TEAM_BACKEND.backendId!, spaceId: 's_remote' }),
                project: {
                    id: 'p1',
                    folders: [
                        { id: 'f_web', path: '/srv/web' },
                        { id: 'f_api', path: '/srv/api' },
                    ],
                },
                folderRemoteUrls: new Map([
                    ['f_web', 'git@github.com:acme/web.git'],
                    ['f_api', 'https://github.com/fork/api.git'],
                ]),
            });
            expect(synced).toBe(true);
            expect(bridge.request.mock.calls.filter(([request]) => request.method !== 'GET')).toEqual([]);
        } finally {
            stop();
        }
    });

    it('gives a linked folder an address only when the Space has none', async () => {
        const patched: unknown[] = [];
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces/s_team/folders': ok([
                { id: 'bf_new', spaceId: 's_team', name: 'renamed', git: null },
                { id: 'bf_known', spaceId: 's_team', name: 'known', git: { url: 'https://github.com/acme/known.git' } },
            ]),
            'PATCH /v1/spaces/s_team/folders/bf_new': req => {
                patched.push(req.body);
                return ok({ id: 'bf_new', spaceId: 's_team', name: 'renamed', git: null });
            },
        });
        const daemon = mockDaemon({
            memberships: [
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'm_mac', pinnedCa: false },
            ],
            links: [{ projectId: 'p1', backendId: TEAM_BACKEND.backendId!, spaceId: 's_team' }],
        });
        Object.assign(daemon.transport, {
            isLocal: true,
            discoverSpaceFolders: async () => ({
                folders: [
                    { folderId: 'bf_new', linkedPath: '/work/new', candidates: [] },
                    { folderId: 'bf_known', linkedPath: '/work/known', candidates: [] },
                ],
            }),
        });
        const store = new Backends();
        const { stop, loaded } = store.start(bridge, daemon.transport);
        await loaded;
        await store.refreshWorker();
        await syncLocalSpaceFolders({
            backends: store,
            project: {
                id: 'p1',
                folders: [
                    { id: 'fld_new', path: '/work/new' },
                    { id: 'fld_known', path: '/work/known' },
                ],
            },
            folderRemoteUrls: new Map([
                ['fld_new', 'https://github.com/acme/new.git'],
                ['fld_known', 'https://github.com/fork/known.git'],
            ]),
        });
        expect(patched).toEqual([{ gitUrl: 'https://github.com/acme/new.git' }]);
        stop();
    });
});
