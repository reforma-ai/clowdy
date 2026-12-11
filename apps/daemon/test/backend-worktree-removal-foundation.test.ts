import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { BackendChats } from '../src/backend/chats';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { assertChatLifecycleMutable, BackendWorktreeRemovals } from '../src/backend/worktreeRemovals';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { RemovalParticipant } from '../src/backend/worktreeRemovals';

const cleanup: (() => void)[] = [];
afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
});

function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'removal-foundation-'));
    let store = new BackendStore(dir);
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanup.push(() => store.close());
    const { admin, client, user } = store.bootstrap()!;
    const bob = store.createUser(admin.principal, 'Bob');
    const team = store.createTeam(admin.principal, 'Shared', user.id);
    store.setMembership(admin.principal, team.id, bob.user.id, 'member');
    const space = store.createSpace(client.principal, team.id, 'Project');
    let machines = new BackendMachines(store);
    const code = machines.createPairing(client.principal).code;
    const pair = machines.pair({ code, machineKey: 'worker', name: 'worker', platform: 'linux', arch: 'x64' });
    machines.update(client.principal, pair.machine.id, { teamId: team.id }, false);
    machines.setSpaceGrant(client.principal, pair.machine.id, space.id, true);
    const worker: BackendPrincipal = { backendId: store.backendId, kind: 'worker', machineId: pair.machine.id };
    store.db.run('INSERT INTO space_folders VALUES (?,?,?,?,?)', ['folder', space.id, 'Repo', null, Date.now()]);
    const participant = (id: string, visibility = 'team', creator = user.id): RemovalParticipant => {
        store.db.run(
            `INSERT INTO chats (id,spaceId,machineId,visibility,creatorUserId,title,folderId,workspace,state,seq,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,'{"mode":"worktree"}','ready',0,?,?)`,
            [id, space.id, pair.machine.id, visibility, creator, id, 'folder', Date.now(), Date.now()]
        );
        return {
            spaceId: space.id,
            chatId: id,
            localChatId: `local_${id}`,
            projectId: 'project',
            folderId: 'folder',
            workspaceId: 'workspace',
        };
    };
    let chats = new BackendChats(store, machines, new BackendTasks(store));
    let service = new BackendWorktreeRemovals(store, machines, chats);
    return {
        dir,
        client,
        user,
        bob,
        worker,
        workerToken: pair.credential.token,
        space,
        participant,
        get store() {
            return store;
        },
        get machines() {
            return machines;
        },
        get chats() {
            return chats;
        },
        get service() {
            return service;
        },
        reserve: (
            participants: RemovalParticipant[],
            disposition: 'archive' | 'delete' = 'archive',
            actor: BackendPrincipal = client.principal
        ) =>
            service.reserve(actor, {
                machineId: pair.machine.id,
                scope: { projectId: 'project', workspaceId: 'workspace' },
                participants,
                disposition,
            }),
        grant: () =>
            machines.grantWorkspace(client.principal, pair.machine.id, bob.user.id, {
                confirmation: BACKEND_WORKSPACE_CONFIRMATION,
            }),
        revoke: () => machines.revokeWorkspace(client.principal, pair.machine.id, bob.user.id),
        reopen: () => {
            store.close();
            store = new BackendStore(dir);
            machines = new BackendMachines(store);
            chats = new BackendChats(store, machines, new BackendTasks(store));
            service = new BackendWorktreeRemovals(store, machines, chats);
        },
    };
}

test('worker HTTP admission uses the recorded user and exact set, with durable reconciliation after revoke', async () => {
    const f = fixture();
    const server = startBackend(f.store);
    cleanup.push(() => server.stop(true));
    const call = (token: string, suffix = '', body?: unknown) =>
        fetch(`http://127.0.0.1:${server.port}/v1/worker/worktree-removals${suffix}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
    const a = f.participant('http_a', 'private', f.bob.user.id);
    f.grant();
    const op = f.reserve([a], 'archive', f.bob.credential.principal);
    expect((await call(f.client.token)).status).toBe(403);
    expect(await (await call(f.workerToken)).json()).toMatchObject({ operations: [{ id: op.id }] });
    expect((await call(f.workerToken, `/${op.id}/admit`, { participants: [a], actorUserId: f.user.id })).status).toBe(
        400
    );
    expect(
        (await call(f.workerToken, `/${op.id}/admit`, { participants: [{ ...a, localChatId: 'other' }] })).status
    ).toBe(409);
    f.revoke();
    expect((await call(f.workerToken, `/${op.id}/admit`, { participants: [a] })).status).toBe(403);
    expect((await call(f.workerToken, `/${op.id}/refuse`, {})).status).toBe(200);
    f.grant();
    const next = f.reserve([a], 'archive', f.bob.credential.principal);
    // Production cannot start a legacy internal reservation without a real initiating workspace session.
    expect((await call(f.workerToken, `/${next.id}/admit`, { participants: [a] })).status).toBe(409);
    // Exercise post-start durable worker reconciliation separately; the public fixture covers live-session admission.
    f.service.admit(f.bob.credential.principal, next.id, [a]);
    expect((await call(f.workerToken, `/${next.id}/admit`, { participants: [a] })).status).toBe(409);
    f.revoke();
    const outcome = {
        journalId: 'native_journal',
        fingerprint: next.fingerprint,
        treeRemoved: true,
        localDispositionComplete: true,
        branchDeleted: false,
    };
    expect((await call(f.workerToken, `/${next.id}/finalize`, outcome)).status).toBe(200);
    expect((await call(f.workerToken, `/${next.id}/finalize`, outcome)).status).toBe(200);
    expect(await (await call(f.workerToken)).json()).toEqual({ operations: [] });
    expect(f.chats.get(f.bob.credential.principal, f.space.id, a.chatId).chat.archivedAt).toBeNumber();
});

test('exact reservations independently authorize all participants and persist until refused or finalized', () => {
    const f = fixture();
    const a = f.participant('a', 'private', f.bob.user.id);
    const b = f.participant('b', 'private', f.bob.user.id);
    const secret = f.participant('secret', 'private');
    expect(() => f.reserve([])).toThrow();
    expect(() => f.reserve([a, a])).toThrow();
    expect(() => f.reserve([a], 'archive', f.bob.credential.principal)).toThrow();
    f.grant();
    expect(() => f.reserve([a, secret], 'archive', f.bob.credential.principal)).toThrow();
    expect(() => f.reserve([{ ...a, folderId: 'wrong' }], 'archive', f.bob.credential.principal)).toThrow();
    expect(() => f.reserve([{ ...a, spaceId: 'wrong' }], 'archive', f.bob.credential.principal)).toThrow();
    const op = f.reserve([b, a], 'archive', f.bob.credential.principal);
    expect(op.participants.map(p => p.chatId)).toEqual(['a', 'b']);
    expect(() => f.reserve([a], 'archive', f.bob.credential.principal)).toThrow();
    expect(() => assertChatLifecycleMutable(f.store, a.chatId)).toThrow();
    expect(f.chats.get(f.bob.credential.principal, f.space.id, a.chatId).chat.id).toBe(a.chatId);
    expect(() => f.service.admit(f.bob.credential.principal, op.id, [a])).toThrow();
    f.reopen();
    expect(() => assertChatLifecycleMutable(f.store, a.chatId)).toThrow();
    f.revoke();
    expect(() => f.service.admit(f.bob.credential.principal, op.id, [a, b])).toThrow();
    f.grant();
    expect(() => f.service.admit(f.bob.credential.principal, op.id, [a, b])).toThrow();
    expect(f.service.refuse(f.bob.credential.principal, op.id).state).toBe('refused');
    expect(() => assertChatLifecycleMutable(f.store, a.chatId)).not.toThrow();
    const changed = f.reserve([a], 'archive', f.bob.credential.principal);
    f.store.db.run("UPDATE chats SET creatorUserId=? WHERE id='a'", [f.user.id]);
    expect(() => f.service.admit(f.bob.credential.principal, changed.id, [a])).toThrow();
    f.service.refuse(f.bob.credential.principal, changed.id);
});

test('started removals retain partial outcomes and finalize archive/delete atomically without replay', () => {
    const f = fixture();
    const a = f.participant('archive_a', 'private', f.bob.user.id);
    const b = f.participant('archive_b', 'private', f.bob.user.id);
    f.grant();
    const op = f.reserve([a, b], 'archive', f.bob.credential.principal);
    expect(() =>
        f.service.finalize(f.worker, op.id, {
            journalId: 'journal',
            fingerprint: op.fingerprint,
            treeRemoved: true,
            localDispositionComplete: true,
            branchDeleted: false,
        })
    ).toThrow();
    expect(f.service.admit(f.bob.credential.principal, op.id, [b, a]).state).toBe('started');
    expect(f.service.pending(f.worker).map(op => op.id)).toEqual([op.id]);
    expect(f.service.get(f.bob.credential.principal, op.id).id).toBe(op.id);
    f.revoke();
    expect(() => f.service.refuse(f.bob.credential.principal, op.id)).toThrow();
    expect(() =>
        f.service.recordProgress({ ...f.worker, machineId: 'wrong' } as BackendPrincipal, op.id, {
            journalId: 'journal',
            fingerprint: op.fingerprint,
            phase: 'tree-removed',
        })
    ).toThrow();
    f.service.recordProgress(f.worker, op.id, {
        journalId: 'journal',
        fingerprint: op.fingerprint,
        phase: 'tree-removed',
        error: 'Branch remains',
    });
    f.reopen();
    expect(() => assertChatLifecycleMutable(f.store, a.chatId)).toThrow();
    f.service.recordProgress(f.worker, op.id, {
        journalId: 'journal',
        fingerprint: op.fingerprint,
        phase: 'local-disposed',
    });
    expect(() =>
        f.service.recordProgress(f.worker, op.id, {
            journalId: 'journal',
            fingerprint: op.fingerprint,
            phase: 'tree-removed',
        })
    ).toThrow();
    const outcome = {
        journalId: 'journal',
        fingerprint: op.fingerprint,
        treeRemoved: true as const,
        localDispositionComplete: true as const,
        branchDeleted: false,
        error: 'Branch remains',
    };
    expect(f.service.finalize(f.worker, op.id, outcome).state).toBe('finalized');
    const archived = f.chats.get(f.bob.credential.principal, f.space.id, a.chatId).chat;
    expect(archived.archivedAt).toBeNumber();
    expect(f.chats.list(f.bob.credential.principal, f.space.id).find(c => c.id === b.chatId)?.archivedAt).toBeNumber();
    expect(() => assertChatLifecycleMutable(f.store, a.chatId)).toThrow();
    expect(f.service.finalize(f.worker, op.id, outcome).outcome).toEqual(outcome);
    expect(f.service.finalize(f.worker, op.id, { ...outcome, journalId: 'journal' }).state).toBe('finalized');
    expect(f.service.pending(f.worker)).toEqual([]);
    expect(() => f.service.finalize(f.worker, op.id, { ...outcome, branchDeleted: true })).toThrow();
    const c = f.participant('delete_c');
    const tasks = new BackendTasks(f.store);
    const task = tasks.create(f.client.principal, f.space.id, { title: 'Deleted chat activity' });
    tasks.link(f.space.id, c.chatId, task.id);
    expect(f.chats.taskActivity(f.client.principal, f.space.id, task.id)).toHaveLength(1);
    const deleted = f.reserve([c], 'delete');
    f.service.admit(f.client.principal, deleted.id, [c]);
    f.service.finalize(f.worker, deleted.id, {
        journalId: 'delete-journal',
        fingerprint: deleted.fingerprint,
        treeRemoved: true,
        localDispositionComplete: true,
        branchDeleted: false,
    });
    expect(() => f.chats.get(f.client.principal, f.space.id, c.chatId)).toThrow();
    expect(() => f.chats.items(f.client.principal, f.space.id, c.chatId, null)).toThrow();
    expect(f.chats.list(f.client.principal, f.space.id).some(chat => chat.id === c.chatId)).toBe(false);
    expect(f.chats.taskActivity(f.client.principal, f.space.id, task.id)).toEqual([]);
    expect(() => f.chats.linkedTasks(f.worker, f.space.id, c.chatId)).toThrow();
    f.reopen();
    expect(() => f.chats.get(f.client.principal, f.space.id, c.chatId)).toThrow();
    expect(
        f.service.finalize(f.worker, deleted.id, {
            journalId: 'delete-journal',
            fingerprint: deleted.fingerprint,
            treeRemoved: true,
            localDispositionComplete: true,
            branchDeleted: false,
        }).state
    ).toBe('finalized');
});

test('v22 upgrade preserves chats and writes the lifecycle schema with a private backup', () => {
    const f = fixture();
    const participant = f.participant('before_migration');
    f.store.db.exec(
        'DROP TABLE backend_chat_dispositions; DROP TABLE worktree_removal_reservations; DROP TABLE worktree_removal_operations; PRAGMA user_version=22'
    );
    f.reopen();
    expect(f.store.upgradeBackup).toBeTruthy();
    expect(existsSync(f.store.upgradeBackup!)).toBe(true);
    expect(f.chats.get(f.client.principal, f.space.id, participant.chatId).chat.id).toBe(participant.chatId);
    expect(f.reserve([participant]).state).toBe('reserved');
});
