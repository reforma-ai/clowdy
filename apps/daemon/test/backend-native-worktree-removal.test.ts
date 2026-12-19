import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_PROTOCOL_VERSION, BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { BackendGitHub } from '../src/backend/github';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { pairWithBackend } from '../src/backend/worker/pair';
import { WorkerStore } from '../src/backend/worker/store';
import { cleanTempDirs, git, makeRepo, startHarness, tempDir } from './helpers';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
afterAll(cleanTempDirs);
test('Stage C2: native worktree removal works on Space-linked projects, isolates members, and deletes origin via Team GitHub or owner personal Git', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'c2-native-removal-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const backendStore = await BackendStore.openSqlite(join(dir, 'backend'));
    cleanup.push(() => backendStore.close());
    const b = (await backendStore.db.write(async tx => backendStore.bootstrap(tx)))!;
    const bob = await backendStore.db.write(async tx => backendStore.createUser(tx, b.admin.principal, 'Bob'));
    await backendStore.db.write(async tx =>
        backendStore.setMembership(tx, b.admin.principal, b.team.id, bob.user.id, 'member')
    );
    const space = await backendStore.db.write(async tx =>
        backendStore.createSpace(tx, b.client.principal, b.team.id, 'Engineering')
    );
    const tasks = new BackendTasks(backendStore);
    const folder = await backendStore.db.write(async tx =>
        tasks.createFolder(tx, b.client.principal, space.id, {
            name: 'repo',
            gitUrl: 'https://github.com/org/repo.git',
        })
    );
    const deletedOrigins: string[] = [];
    const github = new BackendGitHub(backendStore);
    await backendStore.db.write(async tx => github.bindInstallation(tx, b.admin.principal, 1, b.team.id));
    await backendStore.db.write(async tx =>
        github.put(tx, b.client.principal, space.id, {
            repository: 'org/repo',
            installationId: 1,
            repositoryId: 2,
            operations: ['push'],
            revision: 0,
        })
    );
    const server = startBackend(backendStore, {
        githubIssuer: {
            async withToken(_, use) {
                return use('fixture-team-token');
            },
        },
    });
    cleanup.push(() => server.stop(true));
    const h = await startHarness(
        {},
        {
            backendWorker: {
                rescanMs: 10,
                backoffMs: 10,
                maxBackoffMs: 20,
                githubExecute: async input => {
                    expect(input.operation).toBe('delete_branch');
                    expect(input.token).toBe('fixture-team-token');
                    await input.mapping.beforeEffect?.();
                    deletedOrigins.push(input.mapping.deleteOrigin!.branch);
                },
            },
        }
    );
    cleanup.push(() => h.stop());
    const workerStore = new WorkerStore(h.config.dataDir);
    cleanup.push(() => workerStore.close());
    // Seed bare bare/remote repo + main repo pointing origin to remote and github.com/org/repo.git
    const remoteRepo = join(dir, 'origin.git');
    mkdirSync(remoteRepo, { recursive: true });
    expect(Bun.spawnSync(['git', 'init', '--bare', remoteRepo]).exitCode).toBe(0);
    const repoDir = makeRepo(tempDir('linked-repo'), 'repo');
    git(repoDir, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
    const added = h.ok('project.add', {
        name: 'Engineering',
        paths: [repoDir],
    }) as {
        project: {
            id: string;
            folders: {
                id: string;
                path: string;
            }[];
        };
    };
    const projectId = added.project.id;
    const folderId = added.project.folders[0]!.id;
    const folderPath = added.project.folders[0]!.path;
    git(folderPath, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
    const originUrl = git(folderPath, 'remote', 'get-url', '--push', '--all', 'origin').split('\n')[0]!;
    const machines = new BackendMachines(backendStore);
    const paired = await pairWithBackend(workerStore, {
        url: `http://127.0.0.1:${server.port}`,
        code: (await backendStore.db.write(async tx => machines.createPairing(tx, b.client.principal))).code,
    });
    await backendStore.db.write(async tx =>
        machines.update(tx, b.client.principal, paired.machine.id, { teamId: b.team.id }, false)
    );
    await backendStore.db.write(async tx =>
        machines.setSpaceGrant(tx, b.client.principal, paired.machine.id, space.id, true)
    );
    await backendStore.db.write(async tx =>
        machines.grantWorkspace(tx, b.client.principal, paired.machine.id, bob.user.id, {
            confirmation: BACKEND_WORKSPACE_CONFIRMATION,
        })
    );
    workerStore.link(projectId, backendStore.backendId, space.id);
    workerStore.mapFolder(backendStore.backendId, space.id, folder.id, folderPath);
    const deadline = Date.now() + 4000;
    for (;;) {
        const listRes = await fetch(`http://127.0.0.1:${server.port}/v1/machines`, {
            headers: {
                authorization: `Bearer ${b.client.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
        });
        const listJson = (await listRes.json()) as {
            id: string;
            online: boolean;
        }[];
        const healthRes = await fetch(
            `http://127.0.0.1:${server.port}/v1/machines/${paired.machine.id}/daemon/v1/health`,
            {
                headers: {
                    authorization: `Bearer ${b.client.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
            }
        );
        if (listJson.some(m => m.id === paired.machine.id && m.online) && healthRes.status === 200) break;
        if (Date.now() > deadline) throw new Error('Timed out waiting for backend worker control and tunnel connected');
        await Bun.sleep(10);
    }
    // Create a native worktree in repoDir via workspace.create and push its branch to remote
    const wsRes = await fetch(`http://127.0.0.1:${h.daemon.info.port}/v1/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${h.daemon.info.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            requestId: 'create-ws-alice-1',
            type: 'workspace.create',
            projectId,
            folderId,
            branchName: 'team-delete',
        }),
    });
    if (!wsRes.ok) throw new Error(`workspace.create ${wsRes.status}: ${await wsRes.text()}`);
    expect(wsRes.status).toBe(200);
    const wsPayload = (await wsRes.json()) as {
        ok: true;
        data: {
            path: string;
            branch: string;
        };
    };
    const opened = h.ok('workspace.open', {
        projectId,
        folderId,
        path: wsPayload.data.path,
    }) as {
        workspace: {
            id: string;
            path: string;
        };
    };
    const wsDir = opened.workspace.path;
    const aliceBranch = wsPayload.data.branch;
    writeFileSync(join(wsDir, 'team.txt'), 'team');
    git(wsDir, 'add', '.');
    git(wsDir, 'commit', '-qm', 'team branch');
    git(wsDir, 'push', remoteRepo, `HEAD:refs/heads/${aliceBranch}`);
    git(folderPath, 'fetch', remoteRepo, `refs/heads/${aliceBranch}:refs/remotes/origin/${aliceBranch}`);
    const originCommit = git(folderPath, 'rev-parse', `refs/remotes/origin/${aliceBranch}`);
    const chat = h.ok('chat.create', {
        projectId,
        folderId,
        workspaceId: opened.workspace.id,
        title: 'Alice worktree',
    }) as {
        chat: {
            id: string;
        };
    };
    // Bob cannot discover or preview removal of Alice's isolated worktree (native actor isolation via tunnel)
    const bobOptions = await fetch(
        `http://127.0.0.1:${server.port}/v1/machines/${paired.machine.id}/daemon/v1/projects/${projectId}/worktree-removal-options?folderId=${folderId}&workspaceId=${opened.workspace.id}`,
        {
            headers: {
                authorization: `Bearer ${bob.credential.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
        }
    );
    expect(bobOptions.status).toBe(404);
    const ownerOptions = await fetch(
        `http://127.0.0.1:${h.daemon.info.port}/v1/projects/${projectId}/worktree-removal-options?folderId=${folderId}&workspaceId=${opened.workspace.id}`,
        { headers: { authorization: `Bearer ${h.daemon.info.token}` } }
    );
    expect(ownerOptions.status).toBe(200);
    const preview = (await ownerOptions.json()) as {
        removable: boolean;
        confirmation: {
            contentPin: string;
            branch: {
                name: string;
                commit: string;
            };
        };
    };
    expect(preview.removable).toBe(true);
    // Execute workspace.remove with expectedOrigin: deletes origin via Team GitHub lease cleanly!
    const removed = await fetch(`http://127.0.0.1:${h.daemon.info.port}/v1/commands`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${h.daemon.info.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            requestId: 'remove-team-origin-1',
            type: 'workspace.remove',
            projectId,
            folderId,
            path: opened.workspace.path,
            deleteBranch: true,
            expectedBranch: preview.confirmation.branch,
            expectedOrigin: {
                branch: aliceBranch,
                commit: originCommit,
                url: originUrl,
            },
            expectedContentPin: preview.confirmation.contentPin,
            chatDisposition: 'delete',
            expectedChatIds: [chat.chat.id],
        }),
    });
    expect(removed.status).toBe(200);
    const removedBody = (await removed.json()) as {
        ok: boolean;
        data?: {
            phase: string;
            branchOutcome: string;
            originOutcome: string;
            originDeleted?: boolean;
        };
    };
    expect(removedBody.ok).toBe(true);
    expect(removedBody.data).toMatchObject({
        phase: 'completed',
        branchOutcome: 'deleted',
        originOutcome: 'deleted',
        originDeleted: true,
    });
    expect(deletedOrigins).toEqual([aliceBranch]);
    expect(existsSync(wsDir)).toBe(false);
    // Granted non-owner member cannot delete remote origin when Team GitHub push grant is absent (no fallback to owner personal Git!)
    await backendStore.db.write(async tx =>
        github.put(tx, b.client.principal, space.id, {
            repository: 'org/repo',
            installationId: 1,
            repositoryId: 2,
            operations: [],
            revision: 1,
        })
    );
    const bobWsRes = await fetch(
        `http://127.0.0.1:${server.port}/v1/machines/${paired.machine.id}/daemon/v1/commands`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${bob.credential.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                requestId: 'bob-create-ws-1',
                type: 'workspace.create',
                projectId,
                folderId,
                branchName: 'bob-denied',
            }),
        }
    );
    expect(bobWsRes.status).toBe(200);
    const bobCreated = (
        (await bobWsRes.json()) as {
            ok: true;
            data: {
                path: string;
                branch: string;
            };
        }
    ).data;
    const bobOpenRes = await fetch(
        `http://127.0.0.1:${server.port}/v1/machines/${paired.machine.id}/daemon/v1/commands`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${bob.credential.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                requestId: 'bob-open-ws-1',
                type: 'workspace.open',
                projectId,
                folderId,
                path: bobCreated.path,
            }),
        }
    );
    expect(bobOpenRes.status).toBe(200);
    const bobWs = (
        (await bobOpenRes.json()) as {
            ok: true;
            data: {
                workspace: {
                    id: string;
                    path: string;
                };
            };
        }
    ).data.workspace;
    git(bobWs.path, 'push', remoteRepo, `HEAD:refs/heads/${bobCreated.branch}`);
    git(folderPath, 'fetch', remoteRepo, `refs/heads/${bobCreated.branch}:refs/remotes/origin/${bobCreated.branch}`);
    const bobOpt = await fetch(
        `http://127.0.0.1:${server.port}/v1/machines/${paired.machine.id}/daemon/v1/projects/${projectId}/worktree-removal-options?folderId=${folderId}&workspaceId=${bobWs.id}`,
        {
            headers: {
                authorization: `Bearer ${bob.credential.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
        }
    );
    const bobPreview = (await bobOpt.json()) as {
        removable?: boolean;
        reason?: string;
        confirmation?: {
            contentPin: string;
            branch: {
                name: string;
                commit: string;
            };
        };
    };
    expect(bobOpt.status).toBe(200);
    expect(bobPreview.confirmation).toBeDefined();
    const bobRemove = await fetch(
        `http://127.0.0.1:${server.port}/v1/machines/${paired.machine.id}/daemon/v1/commands`,
        {
            method: 'POST',
            headers: {
                authorization: `Bearer ${bob.credential.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                requestId: 'bob-remove-origin-1',
                type: 'workspace.remove',
                projectId,
                folderId,
                path: bobWs.path,
                deleteBranch: true,
                expectedBranch: bobPreview.confirmation!.branch,
                expectedOrigin: {
                    branch: bobCreated.branch,
                    commit: bobPreview.confirmation!.branch.commit,
                    url: originUrl,
                },
                expectedContentPin: bobPreview.confirmation!.contentPin,
                expectedChatIds: [],
            }),
        }
    );
    const bobRemoveJson = (await bobRemove.json()) as {
        ok?: boolean;
        error?: {
            code?: string;
            message?: string;
        };
        data?: {
            phase: string;
            originOutcome: string;
            error?: string;
        };
    };
    // Team GitHub refusal leaves originOutcome failed (never falls back to machine owner's personal Git)
    expect(bobRemoveJson).toMatchObject({
        ok: true,
        data: { originOutcome: 'failed' },
    });
});
