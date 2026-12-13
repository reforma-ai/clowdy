import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { migrateUnlinkedLocalSpaces } from './localMigration';

import type { WorkerUnlinkedSpaceExport } from '@clowdy/protocol';

const dirs: string[] = [];
const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
    await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('migrateUnlinkedLocalSpaces', () => {
    it('exports unlinked projects into the local backend including folders, tasks, attachments, and links cleanly', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'clowdy-migrate-'));
        dirs.push(dir);

        const daemonServer = createServer((req, res) => {
            if (req.url === '/v1/tasks/tsk_1/attachments/att_1') {
                res.writeHead(200, { 'content-type': 'text/plain' });
                res.end('hello');
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>(resolve => daemonServer.listen(0, '127.0.0.1', resolve));
        servers.push(daemonServer);
        const port = (daemonServer.address() as { port: number }).port;

        const exported: WorkerUnlinkedSpaceExport[] = [
            {
                project: {
                    id: 'prj_legacy',
                    name: 'Legacy',
                    taskPrefix: 'LEG',
                    nextNumber: 2,
                    aiMembers: [],
                    folders: [
                        {
                            id: 'fld_old',
                            name: 'repo',
                            path: '/tmp/repo',
                            gitUrl: 'https://github.com/org/repo.git',
                        },
                    ],
                },
                statuses: [{ id: 'sts_1', name: 'To do', category: 'todo', position: 0 }],
                labels: [{ id: 'lbl_1', name: 'Bug', color: '#eb5757' }],
                tasks: [
                    {
                        id: 'tsk_1',
                        number: 1,
                        title: 'Migrate me',
                        description: '',
                        statusId: 'sts_1',
                        priority: null,
                        estimate: null,
                        parentId: null,
                        createdAt: 10,
                        updatedAt: 20,
                        closedAt: null,
                        archivedAt: null,
                        labelIds: ['lbl_1'],
                        dependsOn: [],
                        references: [{ folderId: 'fld_old', path: 'README.md' }],
                    },
                ],
                comments: [{ id: 'tcm_1', taskId: 'tsk_1', body: 'hi', createdAt: 15 }],
                locations: [{ id: 'loc_1', taskId: 'tsk_1', chatId: 'cht_1', path: '/tmp/repo' }],
                localChats: [{ taskId: 'tsk_1', localChatId: 'cht_1', createdAt: 10, updatedAt: 20 }],
                attachments: [
                    { id: 'att_1', taskId: 'tsk_1', name: 'note.txt', mediaType: 'text/plain', size: 5, createdAt: 12 },
                ],
            },
        ];

        const backendCalls: { method: string; path: string; body?: unknown; binary?: boolean }[] = [];
        const daemonCalls: { method: string; path: string; body?: unknown }[] = [];
        const links = new Map<string, string>();

        const result = await migrateUnlinkedLocalSpaces({
            endpoint: { backendId: 'b_local' },
            machineId: 'mch_local',
            daemonInfo: { port, token: 'tok', protocol: 1 },
            pendingFile: join(dir, 'pending.json'),
            backend: async call => {
                backendCalls.push({
                    method: call.method,
                    path: call.path,
                    body: call.body,
                    binary: Boolean(call.binary),
                });
                if (call.method === 'GET' && call.path === '/v1/teams')
                    return { ok: true, status: 200, body: [{ id: 'team_1', name: 'Personal' }] };
                if (call.method === 'GET' && call.path === '/v1/machines')
                    return {
                        ok: true,
                        status: 200,
                        body: [{ id: 'mch_local' }, { id: 'mch_ssh' }],
                    };
                if (call.method === 'POST' && call.path === '/v1/spaces')
                    return { ok: true, status: 200, body: { id: 'spc_new', teamId: 'team_1', name: 'Legacy' } };
                if (call.method === 'GET' && call.path === '/v1/spaces/spc_new/folders')
                    return { ok: true, status: 200, body: [] };
                if (call.method === 'POST' && call.path === '/v1/spaces/spc_new/folders')
                    return {
                        ok: true,
                        status: 200,
                        body: {
                            id: 'fld_backend',
                            spaceId: 'spc_new',
                            name: 'repo',
                            git: { url: 'https://github.com/org/repo.git' },
                        },
                    };
                if (call.method === 'POST' && call.path === '/v1/spaces/spc_new/import')
                    return { ok: true, status: 200, body: { imported: 1, skipped: false } };
                return { ok: true, status: 200, body: {} };
            },
            daemon: async (method, path, body) => {
                daemonCalls.push({ method, path, body });
                if (method === 'GET' && path === '/v1/backend-worker/unlinked-spaces') {
                    return {
                        status: 200,
                        body: exported.filter(item => !links.has(item.project.id)),
                    };
                }
                if (method === 'PUT' && path.startsWith('/v1/backend-worker/links/')) {
                    links.set('prj_legacy', 'spc_new');
                    return { status: 200, body: {} };
                }
                return { status: 200, body: { ok: true } };
            },
        });

        expect(result).toEqual({ migrated: 1, failed: 0 });
        expect(backendCalls.some(c => c.method === 'POST' && c.path === '/v1/machines/mch_ssh/spaces')).toBe(true);
        const imported = backendCalls.find(c => c.path === '/v1/spaces/spc_new/import')?.body as {
            tasks: { references: { folderId: string }[] }[];
        };
        expect(imported.tasks[0]!.references).toEqual([{ folderId: 'fld_backend', path: 'README.md' }]);
        expect(backendCalls.some(c => c.binary && c.path.includes('/tasks/tsk_1/attachments?name=note.txt'))).toBe(
            true
        );
        expect(daemonCalls.some(c => c.method === 'POST' && c.path === '/v1/backend-worker/map-folder')).toBe(true);
        expect(links.get('prj_legacy')).toBe('spc_new');

        // Re-running once linked does nothing.
        expect(
            await migrateUnlinkedLocalSpaces({
                endpoint: { backendId: 'b_local' },
                machineId: 'mch_local',
                daemonInfo: { port, token: 'tok', protocol: 1 },
                pendingFile: join(dir, 'pending.json'),
                backend: async () => ({ ok: true, status: 200, body: {} }),
                daemon: async (method, path) =>
                    method === 'GET' && path === '/v1/backend-worker/unlinked-spaces'
                        ? { status: 200, body: [] }
                        : { status: 200, body: {} },
            })
        ).toEqual({ migrated: 0, failed: 0 });
    });
});
