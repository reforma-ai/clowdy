import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { workerStoreFor } from '../src/backend/client';
import { getChat } from '../src/db/chats';
import { closeFixtures, confirmFixtureClient, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, latch, ScriptEngine, scriptEngines, waitFor } from './helpers';

import type { StreamItem } from '@clowdy/protocol';
import type { Script } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

const post = (body: unknown): RequestInit => ({
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    method: 'POST',
});

test('local project, chat and task actions retain native results and request idempotency', async () => {
    const f = await fixture();
    let sequence = 0;
    const act = async (type: string, fields: Record<string, unknown>) => {
        const body = { type, requestId: `workspace-action-${++sequence}`, ...fields };
        const remote = await f.remote(f.client.token, 'commands', 'POST', post(body));
        const result = await remote.json();
        const native = await f.h.fetch('/v1/commands', post(body));
        expect({ status: remote.status, result }).toEqual({ status: native.status, result: await native.json() });
        expect(result).toMatchObject({ ok: true, requestId: body.requestId });
        return result.data;
    };
    const { project } = await act('project.add', { name: 'Remote fixture' });
    await act('project.update', { projectId: project.id, name: 'Updated fixture' });
    const created = await act('workspace.create', {
        projectId: project.id,
        folderId: project.folders[0].id,
        branchName: 'fixture',
    });
    await act('workspace.open', { projectId: project.id, folderId: project.folders[0].id, path: created.path });
    const { chat } = await act('chat.create', { projectId: project.id, title: 'Fixture chat' });
    await act('chat.rename', { chatId: chat.id, title: 'Renamed fixture' });
    const { task } = await act('task.create', { projectId: project.id, title: 'Fixture task' });
    await act('task.update', { taskId: task.id, title: 'Updated task' });
    await act('task.comment.add', { taskId: task.id, body: 'Ordinary comment' });
    for (const target of ['projects/info', `chats/${chat.id}/workspace`, `tasks/${task.id}/detail`]) {
        const remote = await f.remote(f.client.token, target);
        const native = await f.h.fetch(`/v1/${target}`);
        expect({ status: remote.status, data: await remote.json() }).toEqual({
            status: native.status,
            data: await native.json(),
        });
    }
    await act('chat.setArchived', { chatId: chat.id, archived: true });
    await act('chat.delete', { chatId: chat.id });
    await act('task.archive', { taskId: task.id, cancel: true });
    await act('task.unarchive', { taskId: task.id });
    await act('task.delete', { taskId: task.id });
});

test('machine tunnel supports linked project updates for owner and refuses privileged commands for granted members', async () => {
    const f = await fixture();
    const bob = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));
    await confirmFixtureClient(f, bob.credential.token);
    await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.team.id, bob.user.id, 'member'));
    await f.store.db.write(tx => f.machines.update(tx, f.client.principal, f.machine.id, { teamId: f.team.id }, false));
    await f.store.db.write(tx => f.machines.setSpaceGrant(tx, f.client.principal, f.machine.id, f.space.id, true));
    await f.store.db.write(tx =>
        f.machines.grantWorkspace(tx, f.client.principal, f.machine.id, bob.user.id, {
            confirmation: BACKEND_WORKSPACE_CONFIRMATION,
        })
    );
    const { project } = f.h.ok('project.add', { name: 'Linked fixture' });
    const worker = workerStoreFor(f.h.config.dataDir);
    worker.link(project.id, f.backendId, f.space.id);
    const ownerUpdate = await f.remote(
        f.client.token,
        'commands',
        'POST',
        post({
            type: 'project.update',
            requestId: 'workspace-owner-1',
            projectId: project.id,
            name: 'Updated linked fixture',
        })
    );
    expect(ownerUpdate.status).toBe(200);
    expect(await ownerUpdate.json()).toMatchObject({ ok: true, requestId: 'workspace-owner-1' });
    const bobAdd = await f.remote(
        bob.credential.token,
        'commands',
        'POST',
        post({ type: 'project.add', requestId: 'workspace-denied-1', name: 'Forbidden' })
    );
    expect(bobAdd.status).toBe(403);
    expect(await bobAdd.json()).toMatchObject({ error: 'forbidden' });
    const consent = await f.remote(
        bob.credential.token,
        'commands',
        'POST',
        post({
            type: 'run.decide',
            requestId: 'workspace-denied-2',
            runId: 'run_1',
            approvalId: 'approval_1',
            decision: 'allow_always',
        })
    );
    expect(consent.status).toBe(403);
});

test('ordinary run and chat failures retain native error semantics', async () => {
    const f = await fixture();
    for (const command of [
        { type: 'chat.send', chatId: 'cht_missing', text: 'Hello' },
        { type: 'chat.edit', chatId: 'cht_missing', itemId: 'itm_missing', text: 'Edited' },
        { type: 'chat.fork', chatId: 'cht_missing', itemId: 'itm_missing' },
        { type: 'run.cancel', runId: 'run_missing' },
    ]) {
        const body = { ...command, requestId: `missing-${command.type}` };
        const remote = await f.remote(f.client.token, 'commands', 'POST', post(body));
        const result = await remote.json();
        const native = await f.h.fetch('/v1/commands', post(body));
        expect({ status: remote.status, result }).toEqual({ status: native.status, result: await native.json() });
        expect(result).toMatchObject({ ok: false, requestId: body.requestId, error: { code: 'not_found' } });
    }
});

test('an ordinary scripted turn, queue, edit, fork and run action work through a machine session', async () => {
    const gate = latch();
    const script: Script = async function* ({ number, options }) {
        yield { type: 'session', sessionId: options.resumeSessionId ?? `s${number}` };
        if (number === 1) await gate.wait();
        yield { type: 'text', delta: `answer ${number}`, done: false };
        yield { type: 'text', delta: '', done: true, messageId: `m${number}` };
        yield { type: 'done', result: `answer ${number}` };
    };
    const engine = new ScriptEngine(script);
    engine.canFork = true;
    const f = await fixture({ engines: scriptEngines(engine) });
    let sequence = 0;
    const act = async (type: string, fields: Record<string, unknown>) => {
        const body = { type, requestId: `scripted-action-${++sequence}`, ...fields };
        const remote = await f.remote(f.client.token, 'commands', 'POST', post(body));
        return (await remote.json()) as { ok: boolean; data: any; error?: { code: string } };
    };
    const items = async (chatId: string) =>
        (await (await f.h.fetch(`/v1/chats/${chatId}/items`)).json()) as StreamItem[];
    const project = f.h.openRepo();
    const { data: created } = await act('chat.create', { projectId: project.id, engine: 'fake' });
    const chatId = created.chat.id as string;
    const first = await act('chat.send', { chatId, text: 'one' });
    expect(first.ok).toBe(true);
    // A second message while the turn runs waits in the queue; one is removed and the other runs after the first turn.
    expect((await act('chat.send', { chatId, text: 'two', mode: 'queue' })).ok).toBe(true);
    expect((await act('chat.send', { chatId, text: 'dropped', mode: 'queue' })).ok).toBe(true);
    const queued = getChat(f.h.store.db, chatId)!.queue!;
    expect(queued.map(item => item.text)).toEqual(['two', 'dropped']);
    expect((await act('chat.removeQueued', { chatId, itemId: queued[1].id })).ok).toBe(true);
    expect((await act('run.stopAgents', { runId: first.data.runId })).ok).toBe(true);
    gate.release();
    await waitFor(() => engine.turns.length === 2 && f.h.run(first.data.runId).status === 'succeeded', 'turns to end');
    const all = await items(chatId);
    const user = all.find(item => item.body.kind === 'user' && item.canEdit)!;
    const answer = all.find(item => item.body.kind === 'assistant')!;
    const fork = await act('chat.fork', { chatId, itemId: answer.id });
    expect(fork.ok).toBe(true);
    expect(fork.data.chat.id).not.toBe(chatId);
    const edit = await act('chat.edit', { chatId, itemId: user.id, text: 'one, edited' });
    expect(edit.ok).toBe(true);
    await waitFor(() => engine.turns.length >= 3, 'the edited turn to start');
});

test('actions on another member’s chat or thread are refused across the actor boundary', async () => {
    const f = await fixture();
    const bob = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));
    await confirmFixtureClient(f, bob.credential.token);
    await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.team.id, bob.user.id, 'member'));
    await f.store.db.write(tx => f.machines.update(tx, f.client.principal, f.machine.id, { teamId: f.team.id }, false));
    await f.store.db.write(tx => f.machines.setSpaceGrant(tx, f.client.principal, f.machine.id, f.space.id, true));
    await f.store.db.write(tx =>
        f.machines.grantWorkspace(tx, f.client.principal, f.machine.id, bob.user.id, {
            confirmation: BACKEND_WORKSPACE_CONFIRMATION,
        })
    );
    const project = f.h.openRepo();
    workerStoreFor(f.h.config.dataDir).link(project.id, f.backendId, f.space.id);
    const parent = f.h.ok('chat.create', { projectId: project.id }) as { chat: { id: string } };
    const child = f.h.ok('chat.create', { projectId: project.id, parentChatId: parent.chat.id }) as {
        chat: { id: string };
    };
    const responseParent = await f.remote(
        bob.credential.token,
        'commands',
        'POST',
        post({ type: 'chat.setArchived', requestId: 'actor-parent-1', chatId: parent.chat.id, archived: true })
    );
    expect(responseParent.status).toBe(404);
    expect(await responseParent.json()).toMatchObject({ ok: false, requestId: 'actor-parent-1' });
    const responseChild = await f.remote(
        bob.credential.token,
        'commands',
        'POST',
        post({ type: 'chat.setArchived', requestId: 'actor-child-1', chatId: child.chat.id, archived: true })
    );
    expect(responseChild.status).toBe(404);
    expect(await responseChild.json()).toMatchObject({ ok: false, requestId: 'actor-child-1' });
});

test('a workspace of another project keeps its native not found result', async () => {
    const f = await fixture();
    const a = f.h.openRepo('first');
    const b = f.h.openRepo('second');
    const response = await f.remote(
        f.client.token,
        'commands',
        'POST',
        post({
            type: 'workspace.setComparisonBase',
            requestId: 'workspace-owner-1',
            projectId: a.id,
            workspaceId: `wks_${b.id}`,
            baseBranch: 'main',
        })
    );
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'not_found' } });
});

test('owner can browse host directories over the tunnel while granted members are refused', async () => {
    const f = await fixture();
    const bob = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));
    await confirmFixtureClient(f, bob.credential.token);
    await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.team.id, bob.user.id, 'member'));
    await f.store.db.write(tx => f.machines.update(tx, f.client.principal, f.machine.id, { teamId: f.team.id }, false));
    await f.store.db.write(tx => f.machines.setSpaceGrant(tx, f.client.principal, f.machine.id, f.space.id, true));
    await f.store.db.write(tx =>
        f.machines.grantWorkspace(tx, f.client.principal, f.machine.id, bob.user.id, {
            confirmation: BACKEND_WORKSPACE_CONFIRMATION,
        })
    );
    const rootDir = mkdtempSync(join(tmpdir(), 'clowdy-browse-'));
    try {
        mkdirSync(join(rootDir, 'packages'));
        mkdirSync(join(rootDir, 'apps'));

        const ownerAnswer = await f.remote(f.client.token, `fs/directories?path=${encodeURIComponent(rootDir)}`, 'GET');
        expect(ownerAnswer.status).toBe(200);
        const body = (await ownerAnswer.json()) as {
            path: string;
            entries: { name: string; path: string }[];
        };
        expect(body.entries.map(e => e.name)).toEqual(expect.arrayContaining(['apps', 'packages']));

        const memberAnswer = await f.remote(
            bob.credential.token,
            `fs/directories?path=${encodeURIComponent(rootDir)}`,
            'GET'
        );
        expect(memberAnswer.status).toBe(403);
    } finally {
        rmSync(rootDir, { recursive: true, force: true });
    }
});
