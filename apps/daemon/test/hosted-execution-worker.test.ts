import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';

import { workerStoreFor } from '../src/backend/client';
import { getChat } from '../src/db/chats';
import { closeFixtures, confirmFixtureClient, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, GateEngine, scriptEngines, waitFor } from './helpers';

afterEach(closeFixtures);
afterAll(cleanTempDirs);
const post = (body: unknown) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function setup() {
    const f = await fixture({ engines: scriptEngines(new GateEngine()) });
    const project = f.h.openRepo();
    const worker = workerStoreFor(f.h.config.dataDir);
    worker.link(project.id, f.backendId, f.space.id);
    let sequence = 0;
    const act = async (type: string, fields: Record<string, unknown>) => {
        const response = await f.remote(
            f.client.token,
            'commands',
            'POST',
            post({ type, requestId: `capture-${++sequence}`, ...fields })
        );
        const reply = (await response.json()) as { ok: boolean; data: any; error?: unknown };
        if (!reply.ok) throw new Error(JSON.stringify(reply.error));
        return reply.data;
    };
    const { chat } = await act('chat.create', { projectId: project.id, engine: 'fake' });
    return { f, project, worker, act, chat, registry: f.h.daemon.services.hostedExecutions! };
}

test('authenticated worker first and resumed turns capture fresh execution while queue preserves active binding', async () => {
    const { f, act, chat, registry } = await setup();
    let atLaunch: string | undefined;
    const begin = registry.begin.bind(registry);
    const launched = spyOn(registry, 'begin').mockImplementation(runId => {
        atLaunch = registry.read({ runId, chatId: chat.id })?.executionId;
        begin(runId);
    });
    const first = await act('chat.send', { chatId: chat.id, text: 'first' });
    const owner = { runId: first.runId, chatId: chat.id };
    const binding = registry.read(owner)!;
    expect(binding).toBeDefined();
    await waitFor(() => launched.mock.calls.length > 0, 'source installed before launch');
    expect(atLaunch).toBe(binding.executionId);
    expect(binding.actor.userId).toBe(f.user.id);
    expect(binding.actor.backendId).toBe(f.backendId);
    await act('chat.send', { chatId: chat.id, text: 'queued', mode: 'queue' });
    expect(registry.read(owner)?.executionId).toBe(binding.executionId);
    await act('run.cancel', { runId: first.runId });
    await waitFor(
        () => ['cancelled', 'succeeded', 'failed', 'interrupted'].includes(f.h.run(first.runId).status),
        'stopped first turn'
    );
    expect(binding.lifetime.aborted).toBe(true);
    const resumed = await act('chat.send', { chatId: chat.id, text: 'resume' });
    expect(resumed.runId).toBe(first.runId);
    const next = registry.read(owner)!;
    expect(next).toBeDefined();
    expect(next.executionId).not.toBe(binding.executionId);
    expect(binding.lifetime.aborted).toBe(true);
});

test('Send now from a held queue captures the client that launches the next turn', async () => {
    const { f, act, chat, registry } = await setup();
    const { runId } = await act('chat.send', { chatId: chat.id, text: 'first' });
    const owner = { runId, chatId: chat.id };
    const first = registry.read(owner)!;
    const staged = spyOn(registry, 'stage');
    await act('chat.send', { chatId: chat.id, text: 'queued', mode: 'queue' });
    const item = getChat(f.h.store.db, chat.id)?.queue?.[0];
    expect(item).toBeDefined();
    expect(staged).not.toHaveBeenCalled();
    await act('run.cancel', { runId });
    await waitFor(() => f.h.run(runId).status === 'cancelled', 'first turn stopped and queue held');
    expect(registry.read(owner)).toBeUndefined();

    await act('chat.sendQueued', { chatId: chat.id, itemId: item!.id });
    expect(staged).toHaveBeenCalledTimes(1);
    const resumed = registry.read(owner);
    expect(resumed?.executionId).toBeDefined();
    expect(resumed?.executionId).not.toBe(first.executionId);
    expect(resumed?.actor.userId).toBe(f.user.id);
    expect(resumed?.actor.backendId).toBe(f.backendId);
});

test('same-ID enrollment replacement aborts execution and a direct resume cannot inherit worker authority', async () => {
    const { f, worker, act, chat, registry } = await setup();
    const first = await act('chat.send', { chatId: chat.id, text: 'first' });
    const owner = { runId: first.runId, chatId: chat.id };
    const binding = registry.read(owner)!;
    const membership = worker.membership(f.backendId)!;
    worker.saveMembership({ ...membership, token: `${membership.token}-replaced` });
    expect(binding.lifetime.aborted).toBe(true);
    expect(registry.read(owner)).toBeUndefined();
    worker.saveMembership(membership);
    await f.waitReady();
    await act('run.cancel', { runId: first.runId });
    await waitFor(
        () => ['cancelled', 'succeeded', 'failed', 'interrupted'].includes(f.h.run(first.runId).status),
        'stopped turn'
    );
    f.h.ok('chat.send', { chatId: chat.id, text: 'direct resume' });
    expect(registry.read(owner)).toBeUndefined();
});

test('rolled-back authenticated send installs no execution and schedules no launch', async () => {
    const { f, act, chat, registry } = await setup();
    const staged = spyOn(registry, 'stage');
    const launch = spyOn(registry, 'begin');
    const beforeCommit = f.h.store.beforeCommit;
    f.h.store.beforeCommit = () => {
        throw new Error('Injected rollback');
    };
    try {
        await expect(act('chat.send', { chatId: chat.id, text: 'rollback' })).rejects.toThrow();
    } finally {
        f.h.store.beforeCommit = beforeCommit;
    }
    expect(staged.mock.calls.length).toBe(1);
    expect(launch.mock.calls.length).toBe(0);
    const runId = staged.mock.calls[0]![0];
    expect(registry.read({ runId, chatId: chat.id })).toBeUndefined();
    expect(getChat(f.h.store.db, chat.id)?.orchestratorRunId).toBeUndefined();
});

test('forged actor fields and unstaged background launches cannot inherit an execution', async () => {
    const { f, act, chat, registry } = await setup();
    const { runId } = await act('chat.send', { chatId: chat.id, text: 'first' });
    const owner = { runId, chatId: chat.id };
    const binding = registry.read(owner)!;
    registry.stage(runId, { ...binding.actor });
    registry.begin(runId);
    expect(binding.lifetime.aborted).toBe(true);
    expect(registry.read(owner)).toBeUndefined();
    await act('run.cancel', { runId });
    await act('chat.send', { chatId: chat.id, text: 'second' });
    await waitFor(() => f.h.run(runId).status === 'running', 'second source launch');
    const next = registry.read(owner)!;
    registry.begin(runId);
    expect(next.lifetime.aborted).toBe(true);
    expect(registry.read(owner)).toBeUndefined();
});

test('relink to another authorized Space invalidates the exact captured project binding', async () => {
    const { f, worker, project, act, chat, registry } = await setup();
    const second = await f.store.db.write(tx =>
        f.store.createSpace(tx, f.client.principal, f.team.id, 'Second capture Space')
    );
    const other = f.h.openRepo('second-capture');
    worker.link(other.id, f.backendId, second.id);
    const { runId } = await act('chat.send', { chatId: chat.id, text: 'first' });
    const binding = registry.read({ runId, chatId: chat.id })!;
    expect(binding.actor.workerScope?.spaceIds.has(second.id)).toBe(true);
    worker.link(project.id, f.backendId, second.id);
    expect(binding.lifetime.aborted).toBe(true);
    expect(registry.read(binding.owner)).toBeUndefined();
});

test('authenticated member commands cannot start a machine-owner execution', async () => {
    const { f, chat, registry } = await setup();
    const bob = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Capture member'));
    await confirmFixtureClient(f, bob.credential.token);
    await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.team.id, bob.user.id, 'member'));
    const stage = spyOn(registry, 'stage');
    const response = await f.remote(
        bob.credential.token,
        'commands',
        'POST',
        post({ type: 'chat.send', requestId: crypto.randomUUID(), chatId: chat.id, text: 'forbidden' })
    );
    expect(response.status).toBe(404);
    expect(stage.mock.calls.length).toBe(0);
    expect(getChat(f.h.store.db, chat.id)?.orchestratorRunId).toBeUndefined();
});

test('ending the originating HTTP request does not revoke an installed execution', async () => {
    const { f, chat, registry } = await setup();
    const request = new AbortController();
    const response = await f.remote(f.client.token, 'commands', 'POST', {
        ...post({ type: 'chat.send', requestId: crypto.randomUUID(), chatId: chat.id, text: 'independent lifetime' }),
        signal: request.signal,
    });
    const reply = (await response.json()) as { ok: boolean; data: { runId: string } };
    expect(reply.ok).toBe(true);
    const owner = { runId: reply.data.runId, chatId: chat.id };
    const binding = registry.read(owner)!;
    request.abort();
    expect(binding.lifetime.aborted).toBe(false);
    expect(registry.read(owner)?.executionId).toBe(binding.executionId);
});
