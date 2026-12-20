import { describe, expect, it, vi } from 'vitest';

import { migrateSpaceToBackend } from './backendActions';
import { Backends } from './backendsStore';
import { readSharedSpaces } from './sharedSpaceDirectory';
import { isPortableGitUrl, portableGitUrl, resolveBackendFolderId, syncLocalSpaceFolders } from './spaceSync';
import { LOCAL, mockBackends, mockDaemon, ok, refused, TEAM_BACKEND } from './testing';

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
    });

    it('resolves local folder IDs to backend folder IDs by git URL first and then name', () => {
        const backendFolders: BackendFolder[] = [
            { id: 'bf_web', spaceId: 's_local', name: 'web-renamed', git: { url: 'git@github.com:acme/web.git' } },
            { id: 'bf_api', spaceId: 's_local', name: 'api', git: null },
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
    });

    it('creates missing folders, updates changed git URLs, deletes removed names, and refreshes taskSource', async () => {
        const requests: Array<{ method: string; path: string; body?: unknown }> = [];
        const existing: BackendFolder[] = [
            { id: 'bf_web', spaceId: 's_local', name: 'web', git: null },
            { id: 'bf_old', spaceId: 's_local', name: 'legacy', git: null },
        ];
        const bridge = mockBackends([LOCAL], {
            'GET /v1/spaces/s_local/folders': ok(existing),
            'POST /v1/spaces/s_local/folders': req => {
                requests.push({ method: req.method, path: req.path, body: req.body });
                const body = req.body as { name: string; gitUrl?: string | null };
                return ok({
                    id: `bf_${body.name}`,
                    name: body.name,
                    git: body.gitUrl ? { url: body.gitUrl } : null,
                });
            },
            'PATCH /v1/spaces/s_local/folders/bf_web': req => {
                requests.push({ method: req.method, path: req.path, body: req.body });
                const body = req.body as { name?: string; gitUrl?: string | null };
                return ok({ id: 'bf_web', name: body.name ?? 'web', git: body.gitUrl ? { url: body.gitUrl } : null });
            },
            'DELETE /v1/spaces/s_local/folders/bf_old': req => {
                requests.push({ method: req.method, path: req.path });
                return ok({ deleted: true });
            },
        });
        const daemon = mockDaemon({
            memberships: [{ backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false }],
            links: [{ projectId: 'p1', backendId: LOCAL.backendId!, spaceId: 's_local' }],
        });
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
                ],
            },
            folderRemoteUrls: new Map<string, string | null>([
                ['fld_1', 'git@github.com:acme/web.git'],
                ['fld_2', null],
            ]),
            removedFolderNames: ['legacy'],
            refreshSource,
        });

        expect(requests).toEqual([
            {
                method: 'PATCH',
                path: '/v1/spaces/s_local/folders/bf_web',
                body: { name: 'web', gitUrl: 'git@github.com:acme/web.git' },
            },
            {
                method: 'POST',
                path: '/v1/spaces/s_local/folders',
                body: { name: 'docs' },
            },
            {
                method: 'DELETE',
                path: '/v1/spaces/s_local/folders/bf_old',
            },
        ]);
        expect(refreshSource).toHaveBeenCalledTimes(1);
        stop();
    });
});

describe('migrateSpaceToBackend', () => {
    it('copies tasks, folders, comments, labels, and binary attachments to the new backend Space and relinks', async () => {
        const importedPayloads: unknown[] = [];
        const uploadedPaths: string[] = [];
        const archivedLocal: unknown[] = [];
        const createdFolders: unknown[] = [];

        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/spaces/s_local/tasks': ok({
                prefix: 'WEB',
                statuses: [{ id: 'st_todo', name: 'To do', category: 'todo' }],
                labels: [{ id: 'lb_bug', name: 'Bug', color: 'red' }],
                tasks: [
                    {
                        id: 'tsk_1',
                        number: 1,
                        title: 'Ship Cloud',
                        description: 'Details',
                        statusId: 'st_todo',
                        createdAt: 10,
                        updatedAt: 20,
                        labelIds: ['lb_bug'],
                    },
                ],
                counts: { active: 1, archived: 0 },
            }),
            'GET /v1/spaces/s_local/ai-members': ok([]),
            'GET /v1/spaces/s_local/folders': ok([{ id: 'bf_src', name: 'web', git: null }]),
            'GET /v1/spaces/s_local/archive?limit=100': ok({ tasks: [], nextCursor: null }),
            'GET /v1/spaces/s_local/tasks/tsk_1': ok({
                task: {
                    id: 'tsk_1',
                    number: 1,
                    title: 'Ship Cloud',
                    description: 'Details',
                    statusId: 'st_todo',
                    createdAt: 10,
                    updatedAt: 20,
                    labelIds: ['lb_bug'],
                    locations: [],
                },
                comments: [{ id: 'cmt_1', taskId: 'tsk_1', body: 'Ready', createdAt: 15 }],
                attachments: [{ id: 'att_1', name: 'spec.png', mediaType: 'image/png', bytes: 4 }],
            }),
            'GET /v1/teams': ok([{ id: 't1', name: 'Design', role: 'owner' }]),
            'POST /v1/spaces': ok({ id: 's_cloud', teamId: 't1', name: 'Website' }),
            'GET /v1/machines': ok([{ id: 'm_mac', ownerUserId: 'user_max', name: 'Mac' }]),
            'POST /v1/machines/m_mac/spaces': ok({ ok: true }),
            'POST /v1/spaces/s_cloud/folders': req => {
                createdFolders.push(req.body);
                return ok({ id: 'bf_dst', name: 'web', git: { url: 'git@github.com:acme/web.git' } });
            },
            'POST /v1/spaces/s_cloud/import': req => {
                importedPayloads.push(req.body);
                return ok({ imported: 1 });
            },
            'POST /v1/spaces/s_cloud/tasks/tsk_1/attachments?name=spec.png': req => {
                uploadedPaths.push(req.path);
                return ok({ id: 'att_2', name: 'spec.png', mediaType: 'image/png', bytes: 4 });
            },
            'PATCH /v1/spaces/s_local': req => {
                archivedLocal.push(req.body);
                return ok({ id: 's_local', archivedAt: 1234 });
            },
        });
        bridge.readBinary.mockResolvedValue({
            ok: true,
            status: 200,
            mediaType: 'image/png',
            bytes: new Uint8Array([1, 2, 3, 4]).buffer,
        });

        const daemon = mockDaemon({
            memberships: [
                { backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false },
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'm_mac', pinnedCa: false },
            ],
            links: [{ projectId: 'p1', backendId: LOCAL.backendId!, spaceId: 's_local' }],
        });
        Object.assign(daemon.transport, {
            getProjectsInfo: vi.fn(async () => [
                {
                    projectId: 'p1',
                    folders: [{ folderId: 'fld_1', remoteUrl: 'git@github.com:acme/web.git', exists: true }],
                    workspaces: [],
                },
            ]),
            getRootSnapshot: vi.fn(async () => ({
                projects: [{ id: 'p1', name: 'Website', folders: [{ id: 'fld_1', path: '/src/web' }] }],
                chats: [],
                runs: [],
                settings: {},
            })),
        });

        const store = new Backends();
        const { stop, loaded } = store.start(bridge, daemon.transport);
        await loaded;
        await store.refreshWorker();

        const result = await migrateSpaceToBackend(store, {
            projectId: 'p1',
            projectName: 'Website',
            targetConnection: TEAM_BACKEND,
            teamId: 't1',
        });

        expect(result).toEqual({ ok: true });
        expect(createdFolders).toEqual([{ name: 'web', gitUrl: 'git@github.com:acme/web.git' }]);
        expect(importedPayloads).toHaveLength(1);
        expect(uploadedPaths).toEqual(['/v1/spaces/s_cloud/tasks/tsk_1/attachments?name=spec.png']);
        expect(archivedLocal).toEqual([{ archived: true }]);
        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p1', {
            backendId: TEAM_BACKEND.backendId,
            spaceId: 's_cloud',
        });
        stop();
    });

    it('bounds task detail reads so migrating a Space with 100+ tasks never triggers the 64-call busy limit', async () => {
        const tasks = Array.from({ length: 100 }, (_, i) => ({
            id: `tsk_${i}`,
            number: i + 1,
            title: `Task ${i + 1}`,
            statusId: 'st_1',
            createdAt: 100 + i,
            updatedAt: 100 + i,
        }));
        let activeReads = 0;
        let maxActiveReads = 0;

        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/spaces/s_local/tasks': ok({
                prefix: 'BIG',
                statuses: [{ id: 'st_1', name: 'Todo', category: 'todo' }],
                labels: [],
                tasks,
                counts: { active: tasks.length, archived: 0 },
            }),
            'GET /v1/spaces/s_local/ai-members': ok([]),
            'GET /v1/spaces/s_local/folders': ok([]),
            'GET /v1/spaces/s_local/archive?limit=100': ok({ tasks: [], nextCursor: null }),
            'GET /v1/teams': ok([{ id: 't1', name: 'Personal', role: 'admin' }]),
            'POST /v1/spaces': ok({ id: 's_cloud', teamId: 't1', name: 'Large Space' }),
            'GET /v1/machines': ok([]),
            'POST /v1/machines/m_mac/spaces': ok({ ok: true }),
            'POST /v1/spaces/s_cloud/import': ok({ imported: tasks.length }),
        });
        const originalRequest = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async req => {
            if (req.method === 'GET' && req.path.startsWith('/v1/spaces/s_local/tasks/')) {
                activeReads++;
                maxActiveReads = Math.max(maxActiveReads, activeReads);
                await Promise.resolve();
                activeReads--;
                const id = req.path.split('/').at(-1)!;
                const task = tasks.find(candidate => candidate.id === id)!;
                return ok({ task, comments: [], attachments: [] });
            }
            return originalRequest(req);
        });

        const daemon = mockDaemon({
            memberships: [
                { backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false },
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'm_mac', pinnedCa: false },
            ],
            links: [{ projectId: 'p1', backendId: LOCAL.backendId!, spaceId: 's_local' }],
        });

        const store = new Backends();
        const { stop, loaded } = store.start(bridge, daemon.transport);
        await loaded;
        await store.refreshWorker();

        const result = await migrateSpaceToBackend(store, {
            projectId: 'p1',
            projectName: 'Large Space',
            targetConnection: TEAM_BACKEND,
            teamId: 't1',
        });

        expect(result).toEqual({ ok: true });
        expect(maxActiveReads).toBeLessThanOrEqual(8);
        stop();
    });

    it('merges Personal Space into canonical backend Personal Space, deduplicates folders, and skips duplicate attachments', async () => {
        const spacePayloads: unknown[] = [];
        const createdFolders: unknown[] = [];
        const importedPayloads: unknown[] = [];
        const uploadedPaths: string[] = [];

        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/spaces/s_local/tasks': ok({
                prefix: 'PER',
                statuses: [{ id: 'st_todo', name: 'Todo', category: 'todo' }],
                labels: [],
                tasks: [
                    {
                        id: 'tsk_existing',
                        number: 1,
                        title: 'Already on cloud',
                        statusId: 'st_todo',
                        createdAt: 1,
                        updatedAt: 1,
                        locations: [],
                    },
                    {
                        id: 'tsk_new',
                        number: 2,
                        title: 'New on this Mac',
                        statusId: 'st_todo',
                        createdAt: 2,
                        updatedAt: 2,
                        locations: [],
                    },
                ],
                counts: { active: 2, archived: 0 },
            }),
            'GET /v1/spaces/s_local/ai-members': ok([]),
            'GET /v1/spaces/s_local/folders': ok([{ id: 'bf_src', name: 'Notes', git: null }]),
            'GET /v1/spaces/s_local/archive?limit=100': ok({ tasks: [], nextCursor: null }),
            'GET /v1/spaces/s_local/tasks/tsk_existing': ok({
                task: {
                    id: 'tsk_existing',
                    number: 1,
                    title: 'Already on cloud',
                    statusId: 'st_todo',
                    createdAt: 1,
                    updatedAt: 1,
                    locations: [],
                },
                comments: [],
                attachments: [{ id: 'att_old', name: 'dup.png', mediaType: 'image/png', bytes: 2 }],
            }),
            'GET /v1/spaces/s_local/tasks/tsk_new': ok({
                task: {
                    id: 'tsk_new',
                    number: 2,
                    title: 'New on this Mac',
                    statusId: 'st_todo',
                    createdAt: 2,
                    updatedAt: 2,
                    locations: [],
                },
                comments: [],
                attachments: [{ id: 'att_new', name: 'fresh.png', mediaType: 'image/png', bytes: 2 }],
            }),
            'GET /v1/teams': ok([
                { id: 't_team', name: 'Reforma', role: 'admin' },
                { id: 't_personal', name: 'Personal', role: 'admin' },
            ]),
            'POST /v1/spaces': req => {
                spacePayloads.push(req.body);
                return ok({ id: 's_cloud_personal', teamId: 't_personal', name: 'Personal', personal: true });
            },
            'GET /v1/machines': ok([{ id: 'm_mac', ownerUserId: 'user_max', name: 'Mac' }]),
            'POST /v1/machines/m_mac/spaces': ok({ ok: true }),
            'GET /v1/spaces/s_cloud_personal/folders': ok([{ id: 'bf_existing', name: 'notes', git: null }]),
            'POST /v1/spaces/s_cloud_personal/folders': req => {
                createdFolders.push(req.body);
                return ok({ id: 'bf_created', name: 'other', git: null });
            },
            'POST /v1/spaces/s_cloud_personal/import': req => {
                importedPayloads.push(req.body);
                return ok({ imported: 1, skipped: false, merged: true, importedTaskIds: ['tsk_new'] });
            },
            'POST /v1/spaces/s_cloud_personal/tasks/tsk_new/attachments?name=fresh.png': req => {
                uploadedPaths.push(req.path);
                return ok({ id: 'att_2', name: 'fresh.png', mediaType: 'image/png', bytes: 2 });
            },
            'PATCH /v1/spaces/s_local': ok({ id: 's_local', archivedAt: 1234 }),
        });
        bridge.readBinary.mockResolvedValue({
            ok: true,
            status: 200,
            mediaType: 'image/png',
            bytes: new Uint8Array([1, 2]).buffer,
        });

        const daemon = mockDaemon({
            memberships: [
                { backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false },
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'm_mac', pinnedCa: false },
            ],
            links: [{ projectId: 'p_personal', backendId: LOCAL.backendId!, spaceId: 's_local' }],
        });
        Object.assign(daemon.transport, {
            getRootSnapshot: vi.fn(async () => ({
                projects: [{ id: 'p_personal', name: 'Personal', personal: true, folders: [] }],
                chats: [],
                runs: [],
                settings: {},
            })),
        });

        const store = new Backends();
        const { stop, loaded } = store.start(bridge, daemon.transport);
        await loaded;
        await store.refreshWorker();

        const result = await migrateSpaceToBackend(store, {
            projectId: 'p_personal',
            projectName: 'Personal',
            targetConnection: TEAM_BACKEND,
            teamId: 't_team',
        });

        expect(result).toEqual({ ok: true });
        expect(spacePayloads).toEqual([{ teamId: 't_personal', name: 'Personal', personal: true }]);
        expect(createdFolders).toEqual([]);
        expect((importedPayloads[0] as { mode?: string }).mode).toBe('merge');
        expect(uploadedPaths).toEqual(['/v1/spaces/s_cloud_personal/tasks/tsk_new/attachments?name=fresh.png']);
        stop();
    });

    it.each([
        { kind: 'Personal', personal: true, creationPath: '/v1/spaces' },
        { kind: 'shared', personal: false, creationPath: '/v1/spaces/transfer' },
    ])(
        'resumes attachments in a $kind Space after a quota rejection without switching the source early',
        async ({ kind, personal, creationPath }) => {
            const sourceFolders = personal
                ? [{ id: 'bf_source', name: 'notes', git: null }]
                : ['guide', 'reference'].map(repo => ({
                      id: `bf_${repo}`,
                      name: 'docs',
                      git: { url: `https://github.com/acme/${repo}.git` },
                  }));
            const task = {
                id: 'tsk_source',
                number: 1,
                title: 'Source task',
                statusId: 'st_todo',
                createdAt: 1,
                updatedAt: 1,
                locations: [],
                dependsOn: [],
                references: sourceFolders.map(folder => ({ folderId: folder.id, path: 'README.md' })),
            };
            const createdFolders: BackendFolder[] = [];
            const importedPayloads: unknown[] = [];
            const uploads: string[] = [];
            const archivedLocal: unknown[] = [];
            let quotaFull = true;
            const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
                'GET /v1/spaces/s_local/tasks': ok({
                    prefix: 'PER',
                    statuses: [{ id: 'st_todo', name: 'Todo', category: 'todo' }],
                    labels: [],
                    tasks: [task],
                }),
                'GET /v1/spaces/s_local/folders': ok(sourceFolders),
                'GET /v1/spaces/s_local/archive?limit=100': ok({ tasks: [], nextCursor: null }),
                'GET /v1/spaces/s_local/tasks/tsk_source': ok({
                    task,
                    comments: [],
                    attachments: [
                        { id: 'att_first', name: 'one.txt' },
                        { id: 'att_second', name: 'two.txt' },
                    ],
                }),
                'GET /v1/teams': ok([{ id: 't_personal', name: 'Personal', role: 'admin' }]),
                [`POST ${creationPath}`]: ok({ id: 's_cloud', teamId: 't_personal', personal }),
                'GET /v1/machines': ok([{ id: 'm_mac', ownerUserId: 'user_max', name: 'Mac' }]),
                'POST /v1/machines/m_mac/spaces': ok({}),
                'GET /v1/spaces/s_cloud/folders': () => ok(createdFolders),
                'POST /v1/spaces/s_cloud/folders': req => {
                    const { name, gitUrl } = req.body as { name: string; gitUrl?: string };
                    const folder = {
                        id: `bf_cloud_${createdFolders.length}`,
                        spaceId: 's_cloud',
                        name,
                        git: gitUrl ? { url: gitUrl } : null,
                    };
                    createdFolders.push(folder);
                    return ok(folder);
                },
                'POST /v1/spaces/s_cloud/import': req => {
                    importedPayloads.push(req.body);
                    return ok({
                        imported: quotaFull ? 1 : 0,
                        skipped: false,
                        importedTaskIds: quotaFull ? [task.id] : [],
                        attachmentTaskIds: [task.id],
                    });
                },
                'POST /v1/spaces/s_cloud/tasks/tsk_source/attachments?name=one.txt&sourceAttachmentId=att_first':
                    req => {
                        uploads.push(req.path);
                        return ok({ id: 'att_destination_first' });
                    },
                'POST /v1/spaces/s_cloud/tasks/tsk_source/attachments?name=two.txt&sourceAttachmentId=att_second':
                    req => {
                        uploads.push(req.path);
                        return quotaFull
                            ? refused('too_large', 'Storage limit reached', 413)
                            : ok({ id: 'att_destination_second' });
                    },
                'PATCH /v1/spaces/s_local': req => {
                    archivedLocal.push(req.body);
                    return ok({ archivedAt: 1234 });
                },
            });
            bridge.readBinary.mockResolvedValue({
                ok: true,
                status: 200,
                mediaType: 'text/plain',
                bytes: new Uint8Array([1]).buffer,
            });
            const daemon = mockDaemon({
                memberships: [
                    { backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false },
                    { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'm_mac', pinnedCa: false },
                ],
                links: [{ projectId: 'p_personal', backendId: LOCAL.backendId!, spaceId: 's_local' }],
            });
            Object.assign(daemon.transport, {
                getRootSnapshot: vi.fn(async () => ({
                    projects: [{ id: 'p_personal', name: kind, personal, folders: [] }],
                    chats: [],
                    runs: [],
                    settings: {},
                })),
            });
            const store = new Backends();
            const { stop, loaded } = store.start(bridge, daemon.transport);
            await loaded;
            await store.refreshWorker();
            const input = { projectId: 'p_personal', projectName: kind, targetConnection: TEAM_BACKEND };

            const failed = await migrateSpaceToBackend(store, input);
            expect(failed).toMatchObject({
                ok: false,
                step: 'copy',
                message: expect.stringContaining('Storage limit reached'),
            });
            expect(daemon.linkProjectToBackend).not.toHaveBeenCalled();
            expect(archivedLocal).toEqual([]);
            quotaFull = false;
            const resumed = await migrateSpaceToBackend(store, input);

            expect(resumed).toEqual({ ok: true });
            expect(createdFolders.map(({ name, git }) => ({ name, git }))).toEqual(
                sourceFolders.map(({ name, git }) => ({ name, git }))
            );
            const references = createdFolders.map(folder => ({ folderId: folder.id, path: 'README.md' }));
            expect(importedPayloads).toMatchObject([
                { mode: 'merge', includeAttachmentTaskIds: true, tasks: [{ references }] },
                { mode: 'merge', includeAttachmentTaskIds: true, tasks: [{ references }] },
            ]);
            expect(uploads).toEqual([
                '/v1/spaces/s_cloud/tasks/tsk_source/attachments?name=one.txt&sourceAttachmentId=att_first',
                '/v1/spaces/s_cloud/tasks/tsk_source/attachments?name=two.txt&sourceAttachmentId=att_second',
                '/v1/spaces/s_cloud/tasks/tsk_source/attachments?name=one.txt&sourceAttachmentId=att_first',
                '/v1/spaces/s_cloud/tasks/tsk_source/attachments?name=two.txt&sourceAttachmentId=att_second',
            ]);
            expect(daemon.linkProjectToBackend).toHaveBeenCalledExactlyOnceWith('p_personal', {
                backendId: TEAM_BACKEND.backendId,
                spaceId: 's_cloud',
            });
            expect(archivedLocal).toEqual([{ archived: true }]);
            stop();
        }
    );

    it('excludes orphaned unlinked Spaces on the local backend from sharedSpaces', async () => {
        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/spaces': req =>
                ok(
                    req.connectionId === 'local'
                        ? [{ id: 's_local_orphan', teamId: 't_local', name: 'Personal' }]
                        : [{ id: 's_team', teamId: 't_team', name: 'Design' }]
                ),
        });
        const daemon = mockDaemon({
            memberships: [
                { backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false },
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'm_mac', pinnedCa: false },
            ],
            links: [],
        });

        const store = new Backends();
        const { stop, loaded } = store.start(bridge, daemon.transport);
        await loaded;
        await store.refreshWorker();

        const result = await readSharedSpaces(store);

        expect(result.spaces.map(choice => choice.space.id)).toEqual(['s_team']);
        stop();
    });
});
