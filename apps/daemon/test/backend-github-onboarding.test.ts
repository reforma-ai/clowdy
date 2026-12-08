import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendChats } from '../src/backend/chats';
import { BackendGitHub } from '../src/backend/github';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { WorkerChats } from '../src/backend/worker/chats';
import { workerGitResolver } from '../src/backend/worker/github';
import { pairWithBackend } from '../src/backend/worker/pair';
import { WorkerStore } from '../src/backend/worker/store';
import { BackendWorker } from '../src/backend/worker/worker';
import { getChat } from '../src/db/chats';
import { cleanTempDirs, makeRepo, startHarness, tempDir, waitFor } from './helpers';

afterAll(cleanTempDirs);

test.each(['root', 'worktree'] as const)(
    'first team %s provisioning uses scoped access before durable chat creation',
    async mode => {
        const dir = mkdtempSync(join(tmpdir(), 'github-onboarding-'));
        const store = new BackendStore(join(dir, 'backend'));
        const local = new WorkerStore(join(dir, 'worker'));
        const b = store.bootstrap()!;
        const space = store.createSpace(b.client.principal, b.team.id, 'Space');
        const events: string[] = [];
        const server = startBackend(store, {
            githubIssuer: {
                async withToken(_, use) {
                    return use('fixture-secret');
                },
            },
        });
        const h = await startHarness();
        const origin = makeRepo(tempDir('first-team-source'), 'repo');
        let fetchedCommit: string | undefined;
        const managed = join(dir, 'managed');
        const workerChats = new WorkerChats(h.daemon.services, local, managed);
        const resolve = workerGitResolver(
            h.daemon.services,
            local,
            join(dir, 'credentials'),
            async input => {
                expect(['clone', 'fetch']).toContain(input.operation);
                expect(input.token).toBe('fixture-secret');
                expect(store.db.query('SELECT COUNT(*) AS count FROM machine_requests').get()).toEqual({ count: 0 });
                if (input.operation === 'clone') {
                    expect(
                        Bun.spawnSync(['git', 'clone', '--', origin, input.mapping.cloneDestination!]).exitCode
                    ).toBe(0);
                    expect(
                        Bun.spawnSync(['git', 'remote', 'set-url', 'origin', 'https://github.com/org/repo.git'], {
                            cwd: input.mapping.cloneDestination!,
                        }).exitCode
                    ).toBe(0);
                } else {
                    expect(
                        Bun.spawnSync(['git', 'fetch', '--', origin, '+refs/heads/main:refs/remotes/origin/main'], {
                            cwd: input.mapping.cwd,
                        }).exitCode
                    ).toBe(0);
                }
                if (input.operation === 'clone' && mode === 'worktree') {
                    writeFileSync(join(origin, 'remote-change.txt'), 'Only available after scoped fetch');
                    expect(Bun.spawnSync(['git', 'add', '.'], { cwd: origin }).exitCode).toBe(0);
                    expect(
                        Bun.spawnSync(['git', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Remote fixture update'], {
                            cwd: origin,
                        }).exitCode
                    ).toBe(0);
                    fetchedCommit = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: origin })
                        .stdout.toString()
                        .trim();
                }
                events.push(input.operation);
            },
            managed
        );
        const worker = new BackendWorker(local, {
            ops: {
                ...workerChats.ops,
                'chat.create': async (payload, context) => {
                    expect(events).toEqual(mode === 'worktree' ? ['clone', 'fetch'] : ['clone']);
                    expect(JSON.stringify(payload)).not.toContain('fixture-secret');
                    const result = await workerChats.ops['chat.create']!(payload, context);
                    events.push('create');
                    return result;
                },
            },
            githubResolve: resolve,
        });
        try {
            const machines = new BackendMachines(store);
            const paired = await pairWithBackend(local, {
                url: `http://127.0.0.1:${server.port}`,
                code: machines.createPairing(b.client.principal).code,
            });
            machines.setSpaceGrant(b.client.principal, paired.machine.id, space.id, true);
            machines.update(b.client.principal, paired.machine.id, { teamId: b.team.id }, false);
            const chats = new BackendChats(store, machines, new BackendTasks(store));
            const folder = chats.createFolder(b.client.principal, space.id, {
                name: 'Repo',
                gitUrl: 'https://github.com/org/repo.git',
            });
            const github = new BackendGitHub(store);
            github.bindInstallation(b.admin.principal, 1, b.team.id);
            github.put(b.client.principal, space.id, {
                repository: 'org/repo',
                installationId: 1,
                repositoryId: 2,
                operations: ['clone'],
                revision: 0,
            });
            const invoke = (token: string, identities?: unknown, commandId = 'first', workspace?: unknown) =>
                fetch(`http://127.0.0.1:${server.port}/v1/spaces/${space.id}/chats`, {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${token}`,
                        'x-clowdy-backend-protocol': '1',
                        'content-type': 'application/json',
                    },
                    body: JSON.stringify({
                        commandId,
                        machineId: paired.machine.id,
                        gitIdentities: identities,
                        workspace:
                            workspace ??
                            (mode === 'worktree' ? { mode: 'worktree', base: 'origin/main' } : { mode: 'root' }),
                    }),
                });
            worker.start();
            const deadline = Date.now() + 2000;
            while (!worker.connected(store.backendId)) {
                if (Date.now() > deadline) throw new Error('No worker');
                await Bun.sleep(5);
            }
            expect((await invoke(b.client.token)).status).toBe(400);
            expect(
                (await invoke(b.client.token, { [folder.id]: 'team' }, 'worktree', { mode: 'worktree' })).status
            ).toBe(403);
            const colleague = store.createUser(b.admin.principal, 'Colleague');
            store.setMembership(b.admin.principal, b.team.id, colleague.user.id, 'member');
            expect((await invoke(colleague.credential.token, { [folder.id]: 'personal' })).status).toBe(403);
            github.put(b.client.principal, space.id, {
                repository: 'org/repo',
                installationId: 1,
                repositoryId: 2,
                operations: [],
                revision: 1,
            });
            expect((await invoke(b.client.token, { [folder.id]: 'team' })).status).toBe(403);
            expect(events).toEqual([]);
            github.put(b.client.principal, space.id, {
                repository: 'org/repo',
                installationId: 1,
                repositoryId: 2,
                operations: ['clone', 'fetch'],
                revision: 2,
            });
            const response = await invoke(b.client.token, { [folder.id]: 'team' });
            expect(response.status).toBe(200);
            const created = (await response.json()) as { chat: { id: string } };
            expect(JSON.stringify(created)).not.toContain('fixture-secret');
            while (events.length !== (mode === 'worktree' ? 3 : 2)) {
                if (Date.now() > deadline) throw new Error('No creation');
                await Bun.sleep(5);
            }
            expect(events).toEqual(mode === 'worktree' ? ['clone', 'fetch', 'create'] : ['clone', 'create']);
            if (mode === 'worktree') {
                const link = local.chatLink(store.backendId, created.chat.id)!;
                h.ok('chat.send', { chatId: link.localChatId, text: 'Prepare the pinned team worktree' });
                await waitFor(
                    () => getChat(h.store.db, link.localChatId)?.workspace?.ready,
                    'team worktree preparation'
                );
                const workspace = getChat(h.store.db, link.localChatId)!.workspace!;
                expect(
                    Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: workspace.path }).stdout.toString().trim()
                ).toBe(fetchedCommit!);
            }
            expect((await invoke(b.client.token, { [folder.id]: 'team' })).status).toBe(200);
            expect(events).toEqual(mode === 'worktree' ? ['clone', 'fetch', 'create'] : ['clone', 'create']);
            expect((await invoke(b.client.token, { [folder.id]: 'personal' })).status).toBe(409);
        } finally {
            worker.stop();
            workerChats.stop();
            await h.stop();
            server.stop(true);
            local.close();
            store.close();
            rmSync(dir, { recursive: true, force: true });
        }
    }
);
