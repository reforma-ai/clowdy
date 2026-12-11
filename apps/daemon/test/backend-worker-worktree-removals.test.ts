import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { BackendChats } from '../src/backend/chats';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { WorkerStore } from '../src/backend/worker/store';
import { workerWorktreeRemovals } from '../src/backend/worker/worktreeRemovals';
import { BackendWorktreeRemovals } from '../src/backend/worktreeRemovals';
import { getChat } from '../src/db/chats';
import { insertWorkspace } from '../src/db/workspaces';
import { createChat } from '../src/domain/chats';
import { exclusive, pathKey } from '../src/domain/workspaces';
import { NativeWorktreeRemovalJournal } from '../src/domain/worktreeRemovalJournal';
import { cleanTempDirs, git, latch, makeRepo, startHarness, tempDir, waitFor } from './helpers';

import type { Project } from '@clowdy/protocol';

afterAll(cleanTempDirs);

async function setup(disposition: 'archive' | 'delete' = 'archive', granted = false) {
    const h = await startHarness();
    const root = tempDir('worker-removal');
    const backend = new BackendStore(join(root, 'backend'));
    const worker = new WorkerStore(join(root, 'worker'));
    const server = startBackend(backend);
    let refuseFinalize = true;
    const proxy = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: request => {
            const url = new URL(request.url);
            if (url.pathname.endsWith('/finalize') && refuseFinalize) {
                refuseFinalize = false;
                return new Response(null, { status: 503 });
            }
            return fetch(`http://127.0.0.1:${server.port}${url.pathname}`, request);
        },
    });
    const { admin, client, user } = backend.bootstrap()!;
    const team = backend.createTeam(admin.principal, 'Team', user.id);
    const space = backend.createSpace(client.principal, team.id, 'Project');
    const machines = new BackendMachines(backend);
    const pair = machines.pair({
        code: machines.createPairing(client.principal).code,
        machineKey: 'disposable-worker',
        name: 'Worker',
        platform: 'linux',
        arch: 'x64',
    });
    machines.update(client.principal, pair.machine.id, { teamId: team.id }, false);
    machines.setSpaceGrant(client.principal, pair.machine.id, space.id, true);
    backend.db.run('INSERT INTO space_folders VALUES (?,?,?,?,?)', ['portable', space.id, 'Repo', null, Date.now()]);
    const repo = makeRepo(root, 'repo');
    const path = join(root, 'worktree');
    const other = join(root, 'other-worktree');
    git(repo, 'worktree', 'add', '-q', '-b', 'selected', path);
    git(repo, 'worktree', 'add', '-q', '-b', 'other', other);
    const { project } = h.ok('project.add', { folders: [repo] }) as { project: Project };
    insertWorkspace(h.store.db, {
        id: 'selected-workspace',
        projectId: project.id,
        folderId: project.folders[0]!.id,
        path,
        managed: false,
        ready: true,
        branch: 'selected',
        createdAt: Date.now(),
    });
    const chat = createChat(h.store, { projectId: project.id, workspaceId: 'selected-workspace' });
    worker.saveMembership({
        backendId: backend.backendId,
        machineId: pair.machine.id,
        url: `http://127.0.0.1:${proxy.port}`,
        token: pair.credential.token,
        ca: null,
    });
    worker.link(project.id, backend.backendId, space.id);
    worker.mapFolder(backend.backendId, space.id, 'portable', repo);
    worker.linkChat({
        backendId: backend.backendId,
        chatId: 'routed',
        localChatId: chat.id,
        projectId: project.id,
        folderId: 'portable',
    });
    backend.db.run(
        `INSERT INTO chats (id,spaceId,machineId,visibility,creatorUserId,title,folderId,workspace,state,seq,createdAt,updatedAt)
     VALUES ('routed',?,?,'team',?,'Routed','portable','{"mode":"worktree"}','ready',0,?,?)`,
        [space.id, pair.machine.id, user.id, Date.now(), Date.now()]
    );
    const removals = new BackendWorktreeRemovals(
        backend,
        machines,
        new BackendChats(backend, machines, new BackendTasks(backend))
    );
    const member = backend.createUser(admin.principal, 'Member');
    backend.setMembership(admin.principal, team.id, member.user.id, 'member');
    machines.grantWorkspace(client.principal, pair.machine.id, member.user.id, {
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    const actor = granted ? member.credential.principal : client.principal;
    const operation = removals.reserve(actor, {
        machineId: pair.machine.id,
        disposition,
        scope: { projectId: project.id, workspaceId: 'selected-workspace' },
        participants: [
            {
                spaceId: space.id,
                chatId: 'routed',
                localChatId: chat.id,
                projectId: project.id,
                folderId: 'portable',
                workspaceId: 'selected-workspace',
            },
        ],
    });
    const journal = new NativeWorktreeRemovalJournal(h.daemon.services);
    const reconcile = workerWorktreeRemovals(h.store, worker, journal, h.config.workspacesDir);
    const membership = worker.membership(backend.backendId)!;
    return {
        h,
        worker,
        backend,
        machines,
        client,
        actor,
        member,
        pair,
        project,
        chat,
        operation,
        journal,
        reconcile: () => reconcile(membership, new AbortController().signal),
        removals,
        path,
        other,
        repo,
        async close() {
            proxy.stop(true);
            server.stop(true);
            worker.close();
            backend.close();
            await h.stop();
        },
    };
}

test.each(['archive', 'delete'] as const)(
    'worker removes only the attested tree with %s and reconciles without replay after unavailable finalize',
    async disposition => {
        const f = await setup(disposition, disposition === 'delete');
        try {
            await f.reconcile();
            expect(f.journal.get(f.operation.id)?.phase).toBe('completed');
            expect(existsSync(f.path)).toBe(false);
            expect(existsSync(f.other)).toBe(true);
            expect(git(f.repo, 'branch', '--list', 'selected').trim()).toBe('selected');
            expect(f.removals.get(f.actor, f.operation.id).state).toBe('started');
            expect(
                disposition === 'archive'
                    ? typeof getChat(f.h.store.db, f.chat.id)?.archivedAt === 'number'
                    : !getChat(f.h.store.db, f.chat.id)
            ).toBe(true);
            // A later unrelated directory at the old pathname must survive outcome reconciliation.
            mkdirSync(f.path);
            writeFileSync(join(f.path, 'keep'), 'unrelated');
            await f.reconcile();
            expect(f.removals.get(f.actor, f.operation.id).state).toBe('finalized');
            expect(existsSync(join(f.path, 'keep'))).toBe(true);
        } finally {
            await f.close();
        }
    }
);

test('worker refuses an unlinked affected descendant without changing the worktree', async () => {
    const f = await setup();
    try {
        createChat(f.h.store, { projectId: f.project.id, parentChatId: f.chat.id });
        await f.reconcile();
        expect(f.removals.get(f.actor, f.operation.id).state).toBe('refused');
        expect(f.journal.get(f.operation.id)).toBeUndefined();
        expect(existsSync(f.path)).toBe(true);
        expect(getChat(f.h.store.db, f.chat.id)?.id).toBe(f.chat.id);
        expect(getChat(f.h.store.db, f.chat.id)?.archivedAt).toBeUndefined();
    } finally {
        await f.close();
    }
});

test('worker rechecks a granted actor revoked while native removal is queued', async () => {
    const f = await setup('archive', true);
    const hold = latch();
    const entered = latch();
    const queue = exclusive(f.h.store, pathKey(f.path), undefined, async () => {
        entered.release();
        await hold.wait();
    });
    try {
        await entered.wait();
        const removal = f.reconcile();
        await waitFor(() => f.journal.get(f.operation.id)?.phase === 'prepared', 'native journal preparation');
        f.machines.revokeWorkspace(f.client.principal, f.pair.machine.id, f.member.user.id);
        hold.release();
        await queue;
        await removal;
        expect(f.journal.get(f.operation.id)?.phase).toBe('refused');
        expect(existsSync(f.path)).toBe(true);
        expect(getChat(f.h.store.db, f.chat.id)?.id).toBe(f.chat.id);
        expect(getChat(f.h.store.db, f.chat.id)?.archivedAt).toBeUndefined();
        expect(
            f.removals.get(
                { kind: 'worker', backendId: f.backend.backendId, machineId: f.pair.machine.id },
                f.operation.id
            ).state
        ).toBe('refused');
    } finally {
        hold.release();
        await queue;
        await f.close();
    }
});
