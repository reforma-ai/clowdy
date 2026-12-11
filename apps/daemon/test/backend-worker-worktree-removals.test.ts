import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { BackendChats } from '../src/backend/chats';
import { BackendGitHub } from '../src/backend/github';
import { runTeamGit } from '../src/backend/githubOperations';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { workerGitResolver } from '../src/backend/worker/github';
import { WorkerRemovalOrigins } from '../src/backend/worker/removalOrigins';
import { WorkerStore } from '../src/backend/worker/store';
import { BackendWorker } from '../src/backend/worker/worker';
import { connectWorkspace } from '../src/backend/worker/workspace';
import { previewWorkerWorktreeRemoval, workerWorktreeRemovals } from '../src/backend/worker/worktreeRemovals';
import { BackendWorktreeRemovals } from '../src/backend/worktreeRemovals';
import { getChat } from '../src/db/chats';
import { insertWorkspace } from '../src/db/workspaces';
import { createChat } from '../src/domain/chats';
import { exclusive, pathKey } from '../src/domain/workspaces';
import { NativeWorktreeRemovalJournal } from '../src/domain/worktreeRemovalJournal';
import { GitSwitch } from '../src/git/switch';
import { WriteEnvironment } from '../src/git/writeEnv';
import { cleanTempDirs, git, latch, makeRepo, startHarness, tempDir, waitFor } from './helpers';

import type { Project } from '@clowdy/protocol';
import type { TeamGitHubIssuer } from '../src/backend/github';
import type { GitNetwork } from '../src/github/gitTransport';
import type { runProgram } from '../src/process/run';

afterAll(cleanTempDirs);

async function setup(
    disposition: 'archive' | 'delete' = 'archive',
    granted = false,
    backendOptions: Parameters<typeof startBackend>[1] = {}
) {
    const h = await startHarness();
    const root = tempDir('worker-removal');
    const backend = new BackendStore(join(root, 'backend'));
    const worker = new WorkerStore(join(root, 'worker'));
    const server = startBackend(backend, backendOptions);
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
    const origins = new WorkerRemovalOrigins(h.store, worker, journal, h.daemon.services.gitSwitch);
    const reconcile = workerWorktreeRemovals(h.store, worker, journal, h.config.workspacesDir, origins);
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
        origins,
        root,
        admin,
        team,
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
            expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected').trim()).toBe('selected');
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

async function publicFixture(granted = false, backendOptions: Parameters<typeof startBackend>[1] = {}, shared = true) {
    const f = await setup('archive', granted, backendOptions);
    f.removals.refuse(f.actor, f.operation.id);
    if (!shared) f.machines.update(f.client.principal, f.pair.machine.id, { teamId: null }, false);
    const membership = f.worker.membership(f.backend.backendId)!;
    f.worker.saveMembership({ ...membership, url: f.serverUrl });
    const current = f.worker.membership(f.backend.backendId)!;
    const stop = connectWorkspace(current, (route, init) => {
        if (
            ![
                'chat-worktree-removal-preview',
                'chat-worktree-removal-options-preview',
                'chat-worktree-removal-origin-preview',
                'chat-worktree-removal-personal-origin-preview',
            ].includes(route.operation) ||
            !init.binding ||
            typeof init.body !== 'string'
        )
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
    const call = (
        path: string,
        method = 'GET',
        body?: unknown,
        credential = token,
        extraHeaders: Record<string, string> = {}
    ) =>
        fetch(`${f.serverUrl}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${credential}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
                ...extraHeaders,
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
            expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected').trim()).toBe('selected');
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
        expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected').trim()).toBe('selected');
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
        f.operation.disposition,
        f.operation.scope.options
    );
    const participants = f.operation.participants.map(({ snapshot: _snapshot, ...p }) => p);
    expect(
        (
            await f.call(
                `worker/worktree-removals/${f.operation.id}/admit`,
                'POST',
                { participants },
                f.pair.credential.token,
                { 'x-clowdy-worktree-removal-version': '2' }
            )
        ).status
    ).toBe(200);
    return record;
}

test.each([
    ['archive', false],
    ['delete', true],
] as const)(
    'options confirmation discards exact dirty contents with %s and preserves the requested branch outcome',
    async (disposition, deleteBranch) => {
        const f = await publicFixture(deleteBranch);
        try {
            const shared = f.addRouted('shared-options');
            writeFileSync(join(f.path, 'dirty.txt'), 'discard exactly this');
            const response = await f.call(`${f.base()}/removal-options-preview`, 'POST', {
                expectedPlace: f.expectedPlace,
            });
            expect(response.status).toBe(200);
            const preview = await response.json();
            expect(preview.choices).toMatchObject({
                discardRequired: true,
                deleteBranch: { name: 'selected', commit: git(f.path, 'rev-parse', 'HEAD') },
            });
            expect(preview.participants).toHaveLength(2);
            expect(preview.confirmation).toBeUndefined();
            expect(
                (await f.call(`${f.base()}/removals`, 'POST', { previewId: preview.previewId, disposition })).status
            ).toBe(409);
            const confirmed = await f.call(`${f.base()}/removals`, 'POST', {
                previewId: preview.previewId,
                disposition,
                discard: true,
                ...(deleteBranch && { deleteBranch: true }),
            });
            expect(confirmed.status).toBe(200);
            const operation = await confirmed.json();
            const workerPath = 'worker/worktree-removals';
            expect(await (await f.call(workerPath, 'GET', undefined, f.pair.credential.token)).json()).toEqual({
                operations: [],
            });
            const modern = await (
                await f.call(workerPath, 'GET', undefined, f.pair.credential.token, {
                    'x-clowdy-worktree-removal-version': '2',
                })
            ).json();
            expect(modern.operations[0].id).toBe(operation.id);
            const participants = modern.operations[0].participants.map(
                ({ snapshot: _snapshot, ...p }: { snapshot: string }) => p
            );
            expect(
                (await f.call(`${workerPath}/${operation.id}/admit`, 'POST', { participants }, f.pair.credential.token))
                    .status
            ).toBe(409);
            await f.reconcile();
            const status = await (
                await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`)
            ).json();
            expect(status).toMatchObject({
                state: 'finalized',
                discard: true,
                branchOutcome: deleteBranch ? 'deleted' : 'not-requested',
            });
            expect(existsSync(f.path)).toBe(false);
            expect(existsSync(f.other)).toBe(true);
            expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected').trim()).toBe(
                deleteBranch ? '' : 'selected'
            );
            expect(
                disposition === 'archive'
                    ? typeof getChat(f.h.store.db, shared.id)?.archivedAt === 'number'
                    : !getChat(f.h.store.db, shared.id)
            ).toBe(true);
        } finally {
            await f.close();
        }
    }
);

test('options content pin refuses a changed file with unchanged Git status', async () => {
    const f = await publicFixture();
    try {
        writeFileSync(join(f.path, 'dirty.txt'), 'first bytes');
        const preview = await (
            await f.call(`${f.base()}/removal-options-preview`, 'POST', { expectedPlace: f.expectedPlace })
        ).json();
        const statusBefore = git(f.path, 'status', '--porcelain');
        const confirmed = await (
            await f.call(`${f.base()}/removals`, 'POST', {
                previewId: preview.previewId,
                disposition: 'archive',
                discard: true,
                deleteBranch: true,
            })
        ).json();
        writeFileSync(join(f.path, 'dirty.txt'), 'different bytes');
        expect(git(f.path, 'status', '--porcelain')).toBe(statusBefore);
        await f.reconcile();
        expect(
            await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${confirmed.id}`)).json()
        ).toMatchObject({ state: 'refused' });
        expect(readFileSync(join(f.path, 'dirty.txt'), 'utf8')).toBe('different bytes');
        expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected').trim()).toBe('selected');
        expect(existsSync(f.other)).toBe(true);
    } finally {
        await f.close();
    }
});

test('legacy clean preview tokens cannot authorize new destructive choices', async () => {
    const f = await publicFixture();
    try {
        const preview = await (
            await f.call(`${f.base()}/removal-preview`, 'POST', { expectedPlace: f.expectedPlace })
        ).json();
        expect(preview.choices).toBeUndefined();
        expect(
            (
                await f.call(`${f.base()}/removals`, 'POST', {
                    previewId: preview.previewId,
                    disposition: 'archive',
                    deleteBranch: true,
                })
            ).status
        ).toBe(409);
        expect(
            (
                await f.call(`${f.base()}/removals`, 'POST', {
                    previewId: preview.previewId,
                    disposition: 'archive',
                    discard: true,
                })
            ).status
        ).toBe(409);
        expect(existsSync(f.path)).toBe(true);
    } finally {
        await f.close();
    }
});

test('queued options removal refuses revoked grant before discarding files or deleting a branch', async () => {
    const f = await publicFixture(true);
    const hold = latch();
    const entered = latch();
    let queue: Promise<void> | undefined;
    try {
        writeFileSync(join(f.path, 'dirty.txt'), 'keep on revoke');
        const preview = await (
            await f.call(`${f.base()}/removal-options-preview`, 'POST', { expectedPlace: f.expectedPlace })
        ).json();
        const confirmed = await (
            await f.call(`${f.base()}/removals`, 'POST', {
                previewId: preview.previewId,
                disposition: 'delete',
                discard: true,
                deleteBranch: true,
            })
        ).json();
        queue = exclusive(f.h.store, pathKey(f.path), undefined, async () => {
            entered.release();
            await hold.wait();
        });
        await entered.wait();
        const running = f.reconcile();
        await waitFor(() => f.journal.get(confirmed.id)?.phase === 'prepared', 'queued options journal');
        f.machines.revokeWorkspace(f.client.principal, f.pair.machine.id, f.member.user.id);
        hold.release();
        await queue;
        await running;
        expect(f.journal.get(confirmed.id)?.phase).toBe('refused');
        expect(readFileSync(join(f.path, 'dirty.txt'), 'utf8')).toBe('keep on revoke');
        expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected').trim()).toBe('selected');
        expect(getChat(f.h.store.db, f.chat.id)?.id).toBe(f.chat.id);
    } finally {
        hold.release();
        await queue;
        await f.close();
    }
});

async function confirmedOptionsFixture() {
    const f = await publicFixture();
    const preview = await (
        await f.call(`${f.base()}/removal-options-preview`, 'POST', { expectedPlace: f.expectedPlace })
    ).json();
    const response = await f.call(`${f.base()}/removals`, 'POST', {
        previewId: preview.previewId,
        disposition: 'archive',
        deleteBranch: true,
    });
    expect(response.status).toBe(200);
    const status = await response.json();
    return { ...f, operation: f.removals.get(f.actor, status.id) };
}

test('options recovery finalizes local disposition with a truthful unattempted branch deletion warning', async () => {
    const f = await confirmedOptionsFixture();
    try {
        const record = await admittedNativeFixture(f);
        git(f.repo, 'worktree', 'remove', f.path);
        f.h.store.db.run('UPDATE worktree_removal_journal SET phase=? WHERE operation_id=?', [
            'tree-removed',
            record.operationId,
        ]);
        await f.reconcile();
        const status = await (
            await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${record.operationId}`)
        ).json();
        expect(status).toMatchObject({
            state: 'finalized',
            deleteBranch: true,
            branchOutcome: 'not-attempted',
            progress: 'completed',
        });
        expect(typeof status.error).toBe('string');
        expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected').trim()).toBe('selected');
        expect(typeof getChat(f.h.store.db, f.chat.id)?.archivedAt).toBe('number');
        expect(existsSync(f.other)).toBe(true);
    } finally {
        await f.close();
    }
});

test('options branch crash retains an unknown outcome without guessing success or replaying branch deletion', async () => {
    const f = await confirmedOptionsFixture();
    try {
        const record = await admittedNativeFixture(f);
        git(f.repo, 'worktree', 'remove', f.path);
        f.h.store.db.run('UPDATE worktree_removal_journal SET phase=? WHERE operation_id=?', [
            'tree-removed',
            record.operationId,
        ]);
        f.worker.saveMembership({ ...f.worker.membership(f.backend.backendId)!, url: f.lossyUrl });
        await f.reconcile();
        // Simulate a process crash after the durable branch-start marker, with no conclusive result.
        f.h.store.db.run(
            'UPDATE worktree_removal_journal SET phase=?,branch_outcome=?,error=NULL WHERE operation_id=?',
            ['local-disposed', 'deleting', record.operationId]
        );
        await f.reconcile();
        const status = await (
            await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${record.operationId}`)
        ).json();
        expect(status).toMatchObject({
            state: 'started',
            deleteBranch: true,
            branchOutcome: 'uncertain',
            progress: 'reconciliation-required',
        });
        expect(f.removals.get(f.actor, record.operationId).outcome).not.toHaveProperty('branchDeleted');
        expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected').trim()).toBe('selected');
        await f.reconcile();
        expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected').trim()).toBe('selected');
        expect(existsSync(f.other)).toBe(true);
    } finally {
        await f.close();
    }
});

async function originFixture(
    options: {
        granted?: boolean;
        identity?: 'team' | 'personal';
        lostResult?: boolean;
        issuerGate?: ReturnType<typeof latch>;
        issuerEntered?: ReturnType<typeof latch>;
    } = {}
) {
    const issuerCalls: { permissions: unknown }[] = [];
    const issuer: TeamGitHubIssuer = {
        async withToken(request, use) {
            issuerCalls.push(request);
            options.issuerEntered?.release();
            if (options.issuerGate) await options.issuerGate.wait();
            return use('origin-fixture-secret');
        },
    };
    const f = await publicFixture(options.granted, { githubIssuer: issuer });
    const bare = join(f.root, 'origin.git');
    git(f.root, 'clone', '--bare', f.repo, bare);
    git(f.repo, 'remote', 'add', 'origin', 'https://github.com/acme/repo.git');
    const tip = git(f.path, 'rev-parse', 'HEAD');
    git(f.repo, 'update-ref', 'refs/remotes/origin/selected', tip);
    f.worker.db.run('UPDATE chat_links SET gitIdentity=? WHERE localChatId=?', [options.identity ?? 'team', f.chat.id]);
    f.backend.db.run('UPDATE space_folders SET gitUrl=? WHERE id=?', ['https://github.com/acme/repo.git', 'portable']);
    const github = new BackendGitHub(f.backend);
    github.bindInstallation(f.admin.principal, 1, f.team.id);
    github.put(f.client.principal, f.space.id, {
        repository: 'acme/repo',
        installationId: 1,
        repositoryId: 2,
        operations: ['push'],
        revision: 0,
    });
    let pushes = 0;
    const program: typeof runProgram = async (name, args, input) => {
        expect(JSON.stringify([args, input.env])).not.toContain('origin-fixture-secret');
        const network = args.includes('ls-remote') || args.includes('push');
        const local = args.map(arg =>
            network && arg.startsWith('remote.clowdy-github-') && arg.includes('.url=')
                ? arg.replace(/=.*/, `=${bare}`)
                : arg
        );
        if (args.includes('push')) pushes++;
        const result = Bun.spawnSync([name, ...(network ? ['-c', 'protocol.file.allow=always'] : []), ...local], {
            cwd: input.cwd,
            env: { ...input.env, ...(network && { GIT_ALLOW_PROTOCOL: 'file' }) },
        });
        return {
            code: options.lostResult && args.includes('push') && result.exitCode === 0 ? 1 : result.exitCode,
            stdout: result.stdout.toString(),
            stderr: result.stderr.toString(),
            timedOut: false,
        };
    };
    const machine = new BackendWorker(f.worker, {
        ops: {},
        rescanMs: 20,
        githubResolve: workerGitResolver(
            f.h.daemon.services,
            f.worker,
            join(f.root, 'credentials'),
            input => runTeamGit(input, program),
            undefined,
            f.origins
        ),
    });
    machine.start();
    await waitFor(() => machine.connected(f.backend.backendId), 'origin ephemeral Git worker');
    return {
        ...f,
        bare,
        tip,
        github,
        issuerCalls,
        get pushes() {
            return pushes;
        },
        async close() {
            machine.stop();
            await f.close();
        },
    };
}

async function confirmOrigin(f: Awaited<ReturnType<typeof originFixture>>) {
    const response = await f.call(`${f.base()}/removal-origin-preview`, 'POST', { expectedPlace: f.expectedPlace });
    expect(response.status).toBe(200);
    const preview = await response.json();
    expect(preview.choices.deleteOrigin).toEqual({ branch: 'selected', commit: f.tip, repository: 'acme/repo' });
    const confirmed = await f.call(`${f.base()}/removals`, 'POST', {
        previewId: preview.previewId,
        disposition: 'archive',
        deleteBranch: true,
        deleteOrigin: true,
    });
    expect(confirmed.status).toBe(200);
    return (await confirmed.json()) as { id: string };
}

test('origin opt-in uses actor-issued repository credentials and exact removal-bound CAS after local disposition', async () => {
    const f = await originFixture({ granted: true });
    try {
        const operation = await confirmOrigin(f);
        const legacy = await (
            await f.call('worker/worktree-removals', 'GET', undefined, f.pair.credential.token, {
                'x-clowdy-worktree-removal-version': '2',
            })
        ).json();
        expect(legacy.operations).toEqual([]);
        await f.reconcile();
        const status = await (
            await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`)
        ).json();
        expect(status).toMatchObject({
            state: 'finalized',
            branchOutcome: 'deleted',
            originOutcome: 'deleted',
            deleteOrigin: true,
        });
        expect(git(f.bare, 'branch', '--format=%(refname:short)', '--list', 'selected')).toBe('');
        expect(git(f.repo, 'branch', '--format=%(refname:short)', '--list', 'selected')).toBe('');
        expect(existsSync(f.other)).toBe(true);
        expect(f.issuerCalls).toHaveLength(1);
        expect(f.issuerCalls[0]!.permissions).toEqual({ contents: 'write' });
        expect(f.pushes).toBe(1);
        const record = f.journal.get(operation.id)!;
        expect(
            (
                await f.call(
                    `worker/worktree-removals/${operation.id}/origin-delete`,
                    'POST',
                    { journalId: record.journalId, fingerprint: record.fingerprint },
                    f.pair.credential.token,
                    { 'x-clowdy-worktree-removal-version': '3' }
                )
            ).status
        ).toBe(409);
        expect(f.pushes).toBe(1);
    } finally {
        await f.close();
    }
});

test('origin opt-in never deletes an advanced remote ref and reports truthful partial local success', async () => {
    const f = await originFixture();
    try {
        const operation = await confirmOrigin(f);
        git(f.bare, 'config', 'user.name', 'Fixture');
        git(f.bare, 'config', 'user.email', 'fixture@example.test');
        const advanced = git(
            f.bare,
            'commit-tree',
            git(f.bare, 'rev-parse', 'HEAD^{tree}'),
            '-p',
            f.tip,
            '-m',
            'Advanced'
        );
        git(f.bare, 'update-ref', 'refs/heads/selected', advanced);
        await f.reconcile();
        expect(
            await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`)).json()
        ).toMatchObject({ state: 'finalized', branchOutcome: 'deleted', originOutcome: 'failed' });
        expect(git(f.bare, 'rev-parse', 'refs/heads/selected')).toBe(advanced);
        expect(f.pushes).toBe(0);
        expect(existsSync(f.path)).toBe(false);
        expect(existsSync(f.other)).toBe(true);
    } finally {
        await f.close();
    }
});

test('origin result loss remains uncertain and never replays an already-started push', async () => {
    const f = await originFixture({ lostResult: true });
    try {
        const operation = await confirmOrigin(f);
        await f.reconcile();
        expect(
            await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`)).json()
        ).toMatchObject({ state: 'started', originOutcome: 'uncertain', progress: 'reconciliation-required' });
        expect(git(f.bare, 'branch', '--format=%(refname:short)', '--list', 'selected')).toBe('');
        await f.reconcile();
        expect(f.pushes).toBe(1);
        expect(f.issuerCalls).toHaveLength(1);
    } finally {
        await f.close();
    }
});

test('origin choice is hidden for a personal identity without attempting any credential fallback', async () => {
    const f = await originFixture({ identity: 'personal' });
    try {
        const preview = await (
            await f.call(`${f.base()}/removal-origin-preview`, 'POST', { expectedPlace: f.expectedPlace })
        ).json();
        expect(preview.choices).toMatchObject({ originUnavailable: 'personal-identity' });
        expect(preview.choices.deleteOrigin).toBeUndefined();
        expect(
            (
                await f.call(`${f.base()}/removals`, 'POST', {
                    previewId: preview.previewId,
                    disposition: 'archive',
                    deleteBranch: true,
                    deleteOrigin: true,
                })
            ).status
        ).toBe(409);
        expect(
            (
                await f.call(`spaces/${f.space.id}/github/execute`, 'POST', {
                    identity: 'team',
                    machineId: f.pair.machine.id,
                    repository: 'acme/repo',
                    operation: 'delete_branch',
                    chatId: 'routed',
                    folderId: 'portable',
                })
            ).status
        ).toBe(400);
        expect(f.issuerCalls).toHaveLength(0);
        expect(f.pushes).toBe(0);
        expect(existsSync(f.path)).toBe(true);
    } finally {
        await f.close();
    }
});

test('origin authority is rechecked after asynchronous token issuance and revoke prevents the push', async () => {
    const gate = latch();
    const entered = latch();
    const f = await originFixture({ granted: true, issuerGate: gate, issuerEntered: entered });
    try {
        const operation = await confirmOrigin(f);
        const running = f.reconcile();
        await entered.wait();
        f.machines.revokeWorkspace(f.client.principal, f.pair.machine.id, f.member.user.id);
        gate.release();
        await running;
        const outcome = f.removals.get(
            { backendId: f.backend.backendId, kind: 'worker', machineId: f.pair.machine.id },
            operation.id
        );
        expect(outcome).toMatchObject({
            state: 'finalized',
            outcome: { branchOutcome: 'deleted', originOutcome: 'failed' },
        });
        expect(git(f.bare, 'rev-parse', 'refs/heads/selected')).toBe(f.tip);
        expect(f.pushes).toBe(0);
        expect(existsSync(f.path)).toBe(false);
        expect(existsSync(f.other)).toBe(true);
    } finally {
        gate.release();
        await f.close();
    }
});

test('origin preview hides unsupported providers and missing actor push authority', async () => {
    const f = await originFixture();
    try {
        git(f.repo, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/repo.git');
        const unsupported = await (
            await f.call(`${f.base()}/removal-origin-preview`, 'POST', { expectedPlace: f.expectedPlace })
        ).json();
        expect(unsupported.choices).toMatchObject({ originUnavailable: 'unsupported-provider' });
        expect(unsupported.choices.deleteOrigin).toBeUndefined();
        git(f.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/repo.git');
        f.github.put(f.client.principal, f.space.id, {
            repository: 'acme/repo',
            installationId: 1,
            repositoryId: 2,
            operations: [],
            revision: 1,
        });
        const denied = await (
            await f.call(`${f.base()}/removal-origin-preview`, 'POST', { expectedPlace: f.expectedPlace })
        ).json();
        expect(denied.choices).toMatchObject({ originUnavailable: 'not-authorized' });
        expect(denied.choices.deleteOrigin).toBeUndefined();
        expect(f.issuerCalls).toHaveLength(0);
        expect(f.pushes).toBe(0);
    } finally {
        await f.close();
    }
});

async function personalOriginFixture(
    options: {
        provider?: 'github.com' | 'gitlab.com';
        granted?: boolean;
        shared?: boolean;
        gate?: ReturnType<typeof latch>;
        entered?: ReturnType<typeof latch>;
    } = {}
) {
    const f = await publicFixture(options.granted, {}, options.shared ?? true);
    const provider = options.provider ?? 'github.com';
    const url = `https://${provider}/acme/repo.git`;
    const bare = join(f.root, 'personal-origin.git');
    git(f.root, 'clone', '--bare', f.repo, bare);
    git(f.repo, 'remote', 'add', 'origin', url);
    const tip = git(f.path, 'rev-parse', 'HEAD');
    git(f.repo, 'update-ref', 'refs/remotes/origin/selected', tip);
    f.worker.db.run('UPDATE chat_links SET gitIdentity=? WHERE localChatId=?', ['personal', f.chat.id]);
    f.backend.db.run('UPDATE space_folders SET gitUrl=? WHERE id=?', [url, 'portable']);
    let credentials = 0;
    let pushes = 0;
    const network: GitNetwork = {
        async run(target, kind, env, use) {
            expect(target).toEqual({ cwd: realpathSync(f.repo), remote: 'origin' });
            expect(kind).toBe('write');
            credentials++;
            options.entered?.release();
            if (options.gate) await options.gate.wait();
            // Stand in for the machine's existing configured credential route, with no live remote or secret.
            return use(['-c', 'protocol.file.allow=always'], { ...env, GIT_ALLOW_PROTOCOL: 'file' }, bare);
        },
    };
    const gitSwitch = new GitSwitch({
        store: f.h.store,
        network,
        environment: new WriteEnvironment({
            env: () => ({
                PATH: process.env.PATH,
                HOME: f.root,
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1',
            }),
        }),
    });
    const native = {
        deleteConfirmedOriginBranch: async (...args: Parameters<GitSwitch['deleteConfirmedOriginBranch']>) => {
            // The real native service owns queues, credential awaits, admission and the conditional push.
            const beforeEffect = args[3];
            args[3] = () => {
                pushes++;
                beforeEffect();
            };
            await gitSwitch.deleteConfirmedOriginBranch(...args);
        },
    };
    const origins = new WorkerRemovalOrigins(f.h.store, f.worker, f.journal, native);
    const reconcile = workerWorktreeRemovals(f.h.store, f.worker, f.journal, f.h.config.workspacesDir, origins);
    const preview = async () => {
        const response = await f.call(`${f.base()}/removal-personal-origin-preview`, 'POST', {
            expectedPlace: f.expectedPlace,
        });
        expect(response.status).toBe(200);
        return await response.json();
    };
    const confirm = async () => {
        const answer = await preview();
        expect(answer.choices.deleteOrigin).toEqual({
            branch: 'selected',
            commit: tip,
            repository: `${provider}/acme/repo`,
            identity: 'personal',
        });
        const response = await f.call(`${f.base()}/removals`, 'POST', {
            previewId: answer.previewId,
            disposition: 'archive',
            deleteBranch: true,
            deleteOrigin: true,
        });
        expect(response.status).toBe(200);
        return (await response.json()) as { id: string };
    };
    return {
        ...f,
        bare,
        tip,
        url,
        preview,
        confirm,
        get credentials() {
            return credentials;
        },
        get pushes() {
            return pushes;
        },
        reconcile: () => reconcile(f.worker.membership(f.backend.backendId)!, new AbortController().signal),
        async close() {
            gitSwitch.stop();
            await f.close();
        },
    };
}

test.each([
    ['github.com', false, false],
    ['gitlab.com', true, true],
] as const)(
    'Personal enrolled origin removal uses native %s credentials on its authorized machine',
    async (provider, granted, shared) => {
        const f = await personalOriginFixture({ provider, granted, shared });
        try {
            expect(f.session.operations).toContain('chat-worktree-removal-personal-origin-preview');
            const operation = await f.confirm();
            const old = await (
                await f.call('worker/worktree-removals', 'GET', undefined, f.pair.credential.token, {
                    'x-clowdy-worktree-removal-version': '3',
                })
            ).json();
            expect(old.operations).toEqual([]);
            const modern = await (
                await f.call('worker/worktree-removals', 'GET', undefined, f.pair.credential.token, {
                    'x-clowdy-worktree-removal-version': '4',
                })
            ).json();
            const participants = modern.operations[0].participants.map(
                ({ snapshot: _snapshot, ...p }: { snapshot: string }) => p
            );
            expect(
                (
                    await f.call(
                        `worker/worktree-removals/${operation.id}/admit`,
                        'POST',
                        { participants },
                        f.pair.credential.token,
                        { 'x-clowdy-worktree-removal-version': '3' }
                    )
                ).status
            ).toBe(409);
            await f.reconcile();
            expect(
                await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`)).json()
            ).toMatchObject({ state: 'finalized', originOutcome: 'deleted', branchOutcome: 'deleted' });
            expect(git(f.bare, 'branch', '--format=%(refname:short)', '--list', 'selected')).toBe('');
            expect(f.credentials).toBe(1);
            expect(f.pushes).toBe(1);
            expect(existsSync(f.other)).toBe(true);
        } finally {
            await f.close();
        }
    }
);

test('Personal identity changes before removal refuse without any local or origin mutation', async () => {
    const f = await personalOriginFixture();
    try {
        const operation = await f.confirm();
        f.worker.db.run('UPDATE chat_links SET gitIdentity=? WHERE localChatId=?', ['team', f.chat.id]);
        await f.reconcile();
        expect(
            await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`)).json()
        ).toMatchObject({ state: 'refused' });
        expect(existsSync(f.path)).toBe(true);
        expect(git(f.bare, 'rev-parse', 'refs/heads/selected')).toBe(f.tip);
        expect(f.credentials).toBe(0);
        expect(f.pushes).toBe(0);
    } finally {
        await f.close();
    }
});

test('Personal admission rechecks full grant after native credential authorization awaited', async () => {
    const gate = latch();
    const entered = latch();
    const f = await personalOriginFixture({ provider: 'gitlab.com', granted: true, gate, entered });
    try {
        const operation = await f.confirm();
        const running = f.reconcile();
        await entered.wait();
        f.machines.revokeWorkspace(f.client.principal, f.pair.machine.id, f.member.user.id);
        gate.release();
        await running;
        expect(
            f.removals.get(
                { backendId: f.backend.backendId, kind: 'worker', machineId: f.pair.machine.id },
                operation.id
            )
        ).toMatchObject({ state: 'finalized', outcome: { originOutcome: 'failed', branchOutcome: 'deleted' } });
        expect(git(f.bare, 'rev-parse', 'refs/heads/selected')).toBe(f.tip);
        expect(f.pushes).toBe(0);
        expect(existsSync(f.other)).toBe(true);
    } finally {
        gate.release();
        await f.close();
    }
});

test('Personal origin deletion conditionally preserves an advanced ref and never retries a rejected push', async () => {
    const f = await personalOriginFixture({ provider: 'gitlab.com' });
    try {
        const operation = await f.confirm();
        git(f.bare, 'config', 'user.name', 'Fixture');
        git(f.bare, 'config', 'user.email', 'fixture@example.test');
        const advanced = git(
            f.bare,
            'commit-tree',
            git(f.bare, 'rev-parse', 'HEAD^{tree}'),
            '-p',
            f.tip,
            '-m',
            'Advanced'
        );
        git(f.bare, 'update-ref', 'refs/heads/selected', advanced);
        await f.reconcile();
        expect(
            await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`)).json()
        ).toMatchObject({ state: 'started', originOutcome: 'uncertain', progress: 'reconciliation-required' });
        expect(git(f.bare, 'rev-parse', 'refs/heads/selected')).toBe(advanced);
        await f.reconcile();
        expect(f.pushes).toBe(1);
        expect(f.credentials).toBe(1);
    } finally {
        await f.close();
    }
});

test('Personal identity is rechecked after native credential awaits and never switches execution identity', async () => {
    const gate = latch();
    const entered = latch();
    const f = await personalOriginFixture({ gate, entered });
    try {
        const operation = await f.confirm();
        const running = f.reconcile();
        await entered.wait();
        f.worker.db.run('UPDATE chat_links SET gitIdentity=? WHERE localChatId=?', ['team', f.chat.id]);
        gate.release();
        await running;
        expect(
            await (await f.call(`workspace-sessions/${f.session.id}/worktree-removals/${operation.id}`)).json()
        ).toMatchObject({ state: 'finalized', originOutcome: 'failed' });
        expect(git(f.bare, 'rev-parse', 'refs/heads/selected')).toBe(f.tip);
        expect(f.credentials).toBe(1);
        expect(f.pushes).toBe(0);
    } finally {
        gate.release();
        await f.close();
    }
});

test('Team origin on the Personal-capable route still refuses without an App issuer and never falls back', async () => {
    const f = await personalOriginFixture();
    try {
        f.worker.db.run('UPDATE chat_links SET gitIdentity=? WHERE localChatId=?', ['team', f.chat.id]);
        const preview = await f.preview();
        expect(preview.choices).toMatchObject({ originUnavailable: 'issuer-unavailable' });
        expect(preview.choices.deleteOrigin).toBeUndefined();
        expect(
            (
                await f.call(`${f.base()}/removals`, 'POST', {
                    previewId: preview.previewId,
                    disposition: 'archive',
                    deleteBranch: true,
                    deleteOrigin: true,
                })
            ).status
        ).toBe(409);
        expect(f.credentials).toBe(0);
        expect(f.pushes).toBe(0);
        expect(existsSync(f.path)).toBe(true);
    } finally {
        await f.close();
    }
});
