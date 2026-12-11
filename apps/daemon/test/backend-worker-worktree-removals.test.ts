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
import { connectWorkspace } from '../src/backend/worker/workspace';
import { previewWorkerWorktreeRemoval, workerWorktreeRemovals } from '../src/backend/worker/worktreeRemovals';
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
        space,
        user,
        lossyUrl: membership.url,
        serverUrl: `http://127.0.0.1:${server.port}`,
        project,
        chat,
        operation,
        journal,
        reconcile: () => reconcile(worker.membership(membership.backendId)!, new AbortController().signal),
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
        const f = await confirmedFixture(disposition, disposition === 'delete');
        f.worker.saveMembership({ ...f.worker.membership(f.backend.backendId)!, url: f.lossyUrl });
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
    const f = await confirmedFixture();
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
    const f = await confirmedFixture('archive', true);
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

async function publicFixture(granted = false) {
    const f = await setup('archive', granted);
    f.removals.refuse(f.actor, f.operation.id);
    const membership = f.worker.membership(f.backend.backendId)!;
    f.worker.saveMembership({ ...membership, url: f.serverUrl });
    const current = f.worker.membership(f.backend.backendId)!;
    const stop = connectWorkspace(current, (route, init) => {
        if (route.operation !== 'chat-worktree-removal-preview' || !init.binding || typeof init.body !== 'string')
            throw new Error('Unexpected fixture operation');
        return previewWorkerWorktreeRemoval(
            f.h.store,
            f.worker,
            current,
            init.binding,
            f.h.config.workspacesDir,
            route,
            init.body,
            init.signal
        );
    });
    const token = granted ? f.member.credential.token : f.client.token;
    const call = (path: string, method = 'GET', body?: unknown, credential = token) =>
        fetch(`${f.serverUrl}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${credential}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
    const connect = async () => {
        for (let attempt = 0; attempt < 150; attempt++) {
            const response = await call(`machines/${f.pair.machine.id}/workspace-sessions`, 'POST');
            if (response.ok) return (await response.json()) as { id: string; operations: string[] };
            await Bun.sleep(10);
        }
        throw new Error('Workspace session did not become ready');
    };
    const session = await connect();
    const expectedPlace = {
        projectId: f.project.id,
        chatId: f.chat.id,
        folderId: f.project.folders[0]!.id,
        workspaceId: 'selected-workspace',
    };
    const base = (id = session.id) => `workspace-sessions/${id}/spaces/${f.space.id}/chats/routed/worktree`;
    const addRouted = (id: string, visibility = 'team', creator = f.user.id) => {
        const local = createChat(f.h.store, { projectId: f.project.id, workspaceId: 'selected-workspace' });
        f.worker.linkChat({
            backendId: f.backend.backendId,
            chatId: id,
            localChatId: local.id,
            projectId: f.project.id,
            folderId: 'portable',
        });
        f.backend.db.run(
            `INSERT INTO chats (id,spaceId,machineId,visibility,creatorUserId,title,folderId,workspace,state,seq,createdAt,updatedAt)
             VALUES (?,?,?,?,?,?,'portable','{"mode":"worktree"}','ready',0,?,?)`,
            [id, f.space.id, f.pair.machine.id, visibility, creator, id, Date.now(), Date.now()]
        );
        return local;
    };
    return {
        ...f,
        call,
        connect,
        session,
        expectedPlace,
        base,
        addRouted,
        async close() {
            stop();
            await f.close();
        },
    };
}

test.each(['archive', 'delete'] as const)(
    'public session confirmation performs exact shared %s and retains status after disposition',
    async disposition => {
        const f = await publicFixture(disposition === 'delete');
        try {
            const second = f.addRouted('shared');
            expect(f.session.operations).toContain('chat-worktree-removal-preview');
            const preview = await f.call(`${f.base()}/removal-preview`, 'POST', { expectedPlace: f.expectedPlace });
            expect(preview.status).toBe(200);
            const answer = await preview.json();
            expect(answer.participants.map((p: { chatId: string }) => p.chatId)).toEqual(['routed', 'shared']);
            expect(answer.participants[0].localChatId).toBeUndefined();
            expect(
                (
                    await f.call(`${f.base()}/removals`, 'POST', {
                        previewId: answer.previewId,
                        disposition,
                        localChatIds: [f.chat.id],
                    })
                ).status
            ).toBe(400);
            const confirm = await f.call(`${f.base()}/removals`, 'POST', { previewId: answer.previewId, disposition });
            expect(confirm.status).toBe(200);
            const operation = await confirm.json();
            expect(operation.state).toBe('reserved');
            expect(operation.id).toBe(answer.operationId);
            expect(
                (await f.call(`${f.base()}/removals`, 'POST', { previewId: answer.previewId, disposition })).status
            ).toBe(409);
            await f.reconcile();
            const status = await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`);
            expect(await status.json()).toMatchObject({ state: 'finalized', disposition, progress: 'completed' });
            expect(existsSync(f.path)).toBe(false);
            expect(existsSync(f.other)).toBe(true);
            expect(git(f.repo, 'branch', '--list', 'selected').trim()).toBe('selected');
            if (disposition === 'archive') {
                expect(typeof getChat(f.h.store.db, second.id)?.archivedAt).toBe('number');
            } else {
                expect(getChat(f.h.store.db, second.id)).toBeUndefined();
            }
        } finally {
            await f.close();
        }
    }
);

test('public confirmation is bound to its exact session and session closure while queued prevents removal', async () => {
    const f = await publicFixture();
    const hold = latch();
    const entered = latch();
    const queue = exclusive(f.h.store, pathKey(f.path), undefined, async () => {
        entered.release();
        await hold.wait();
    });
    try {
        await entered.wait();
        const preview = await (
            await f.call(`${f.base()}/removal-preview`, 'POST', { expectedPlace: f.expectedPlace })
        ).json();
        const fresh = await f.connect();
        expect(
            (
                await f.call(`${f.base(fresh.id)}/removals`, 'POST', {
                    previewId: preview.previewId,
                    disposition: 'archive',
                })
            ).status
        ).toBe(409);
        const operation = await (
            await f.call(`${f.base()}/removals`, 'POST', { previewId: preview.previewId, disposition: 'archive' })
        ).json();
        const running = f.reconcile();
        await waitFor(() => f.journal.get(operation.id)?.phase === 'prepared', 'queued public journal');
        expect((await f.call(`workspace-sessions/${f.session.id}`, 'DELETE')).status).toBe(200);
        hold.release();
        await queue;
        await running;
        expect(f.journal.get(operation.id)?.phase).toBe('refused');
        expect(existsSync(f.path)).toBe(true);
        const status = await f.call(`workspace-sessions/${fresh.id}/worktree-removals/${operation.id}`);
        expect(await status.json()).toMatchObject({ state: 'refused', progress: null });
    } finally {
        hold.release();
        await queue;
        await f.close();
    }
});

test('public preview denies a private affected chat and a member without a full machine grant', async () => {
    const f = await publicFixture(true);
    try {
        f.addRouted('private', 'private', f.user.id);
        expect((await f.call(`${f.base()}/removal-preview`, 'POST', { expectedPlace: f.expectedPlace })).status).toBe(
            404
        );
        expect(existsSync(f.path)).toBe(true);
        f.machines.revokeWorkspace(f.client.principal, f.pair.machine.id, f.member.user.id);
        expect((await f.call(`machines/${f.pair.machine.id}/workspace-sessions`, 'POST')).status).toBe(403);
        expect([403, 404]).toContain(
            (await f.call(`${f.base()}/removal-preview`, 'POST', { expectedPlace: f.expectedPlace })).status
        );
    } finally {
        await f.close();
    }
});

test('public preview blocks a dirty worktree without offering a removal confirmation', async () => {
    const f = await publicFixture();
    try {
        writeFileSync(join(f.path, 'unsaved.txt'), 'keep this work');
        const response = await f.call(`${f.base()}/removal-preview`, 'POST', { expectedPlace: f.expectedPlace });
        expect(response.status).toBe(200);
        const preview = await response.json();
        expect(preview.state).toBe('blocked');
        expect(preview.previewId).toBeUndefined();
        expect(existsSync(join(f.path, 'unsaved.txt'))).toBe(true);
    } finally {
        await f.close();
    }
});

test('confirmed native place changes refuse without mutating either worktree', async () => {
    const f = await publicFixture();
    try {
        const preview = await (
            await f.call(`${f.base()}/removal-preview`, 'POST', { expectedPlace: f.expectedPlace })
        ).json();
        const operation = await (
            await f.call(`${f.base()}/removals`, 'POST', { previewId: preview.previewId, disposition: 'archive' })
        ).json();
        f.h.store.db.run('UPDATE workspaces SET path=? WHERE id=?', [f.other, 'selected-workspace']);
        await f.reconcile();
        expect(
            await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`)).json()
        ).toMatchObject({ state: 'refused' });
        expect(f.journal.get(operation.id)).toBeUndefined();
        expect(existsSync(f.path)).toBe(true);
        expect(existsSync(f.other)).toBe(true);
    } finally {
        await f.close();
    }
});

test('worker releases a backend-started admission only with durable native no-tree-effect evidence', async () => {
    const f = await setup();
    try {
        f.journal.prepare(
            f.operation.id,
            f.operation.fingerprint,
            f.project.id,
            'selected-workspace',
            [f.chat.id],
            'archive'
        );
        f.removals.admit(f.actor, f.operation.id, f.operation.participants);
        await f.reconcile();
        expect(f.journal.get(f.operation.id)?.phase).toBe('refused');
        expect(f.removals.get(f.actor, f.operation.id).state).toBe('refused');
        expect(existsSync(f.path)).toBe(true);
        expect(getChat(f.h.store.db, f.chat.id)?.id).toBe(f.chat.id);
    } finally {
        await f.close();
    }
});

async function confirmedFixture(disposition: 'archive' | 'delete' = 'archive', granted = false) {
    const f = await publicFixture(granted);
    const preview = await (
        await f.call(`${f.base()}/removal-preview`, 'POST', { expectedPlace: f.expectedPlace })
    ).json();
    const response = await f.call(`${f.base()}/removals`, 'POST', { previewId: preview.previewId, disposition });
    expect(response.status).toBe(200);
    const status = await response.json();
    return { ...f, operation: f.removals.get(f.actor, status.id) };
}

test('worker resumes only native disposition after positively journaled tree removal under the pinned public session', async () => {
    const f = await confirmedFixture();
    try {
        const record = await admittedNativeFixture(f);
        git(f.repo, 'worktree', 'remove', f.path);
        f.h.store.db.run('UPDATE worktree_removal_journal SET phase=? WHERE operation_id=?', [
            'tree-removed',
            record.operationId,
        ]);
        await f.reconcile();
        expect(f.journal.get(record.operationId)?.phase).toBe('completed');
        expect(
            await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${record.operationId}`)).json()
        ).toMatchObject({ state: 'finalized', progress: 'completed' });
        expect(typeof getChat(f.h.store.db, f.chat.id)?.archivedAt).toBe('number');
        expect(git(f.repo, 'branch', '--list', 'selected').trim()).toBe('selected');
        expect(existsSync(f.other)).toBe(true);
    } finally {
        await f.close();
    }
});

test('an ambiguous native Git crash reports reconciliation required without inferring removal from absence', async () => {
    const f = await confirmedFixture();
    try {
        const record = await admittedNativeFixture(f);
        git(f.repo, 'worktree', 'remove', f.path);
        f.h.store.db.run('UPDATE worktree_removal_journal SET phase=? WHERE operation_id=?', [
            'removing',
            record.operationId,
        ]);
        await f.reconcile();
        expect(
            await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${record.operationId}`)).json()
        ).toMatchObject({ state: 'started', progress: 'reconciliation-required' });
        expect(getChat(f.h.store.db, f.chat.id)?.id).toBe(f.chat.id);
        expect(getChat(f.h.store.db, f.chat.id)?.archivedAt).toBeUndefined();
        expect(f.journal.get(record.operationId)?.phase).toBe('removing');
        expect(existsSync(f.other)).toBe(true);
    } finally {
        await f.close();
    }
});

async function admittedNativeFixture(f: Awaited<ReturnType<typeof confirmedFixture>>) {
    const record = f.journal.prepare(
        f.operation.id,
        f.operation.fingerprint,
        f.project.id,
        'selected-workspace',
        [f.chat.id],
        'archive'
    );
    const participants = f.operation.participants.map(({ snapshot: _snapshot, ...p }) => p);
    expect(
        (
            await f.call(
                `worker/worktree-removals/${f.operation.id}/admit`,
                'POST',
                { participants },
                f.pair.credential.token
            )
        ).status
    ).toBe(200);
    return record;
}
