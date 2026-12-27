import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import {
    DEFAULT_EPHEMERAL_GIT_TIMEOUT_MS,
    EphemeralGitChannel,
    EphemeralGitReceiver,
    MAX_EPHEMERAL_GIT_TIMEOUT_MS,
} from '../src/backend/githubChannel';

import type { EphemeralGitRequest, EphemeralGitScope } from '../src/backend/githubChannel';

const scope: EphemeralGitScope = {
    backendId: 'backend',
    machineId: 'machine',
    spaceId: 'space',
    chatId: 'chat',
    folderId: 'folder',
    actorUserId: 'member',
    repository: 'org/repo',
    operation: 'push',
};
test('authenticated session roundtrip is one operation; responses contain no credential or arbitrary error', async () => {
    const requests: EphemeralGitRequest[] = [];
    const responses: unknown[] = [];
    let operations = 0;
    const receiver = new EphemeralGitReceiver(
        scope,
        async actual => {
            expect(actual).toEqual(scope);
            expect(actual).not.toHaveProperty('token');
            return async token => {
                expect(token).toBe('fixture-secret');
                operations++;
            };
        },
        response => {
            responses.push(response);
            channel.receive(response);
        }
    );
    const channel = new EphemeralGitChannel(scope, request => {
        requests.push(request);
        void receiver.receive(request);
        return true;
    });
    await channel.execute(scope, 'fixture-secret');
    await receiver.receive(requests[0]);
    expect(operations).toBe(1);
    expect(responses).toEqual([{ type: 'github.git.result', id: requests[0].id, ok: true }]);
    expect(JSON.stringify(responses)).not.toContain('fixture-secret');
    receiver.disconnect();
    channel.disconnect();
});
test('wrong machine, wrong repository mapping and unsupported command cannot execute', async () => {
    let operations = 0;
    const responses: unknown[] = [];
    const receiver = new EphemeralGitReceiver(
        scope,
        async actual => {
            if (
                actual.repository !== scope.repository ||
                actual.actorUserId !== scope.actorUserId ||
                actual.spaceId !== scope.spaceId
            )
                throw new Error('private reason fixture-secret');
            return async () => {
                operations++;
            };
        },
        response => responses.push(response)
    );
    const base = { ...scope, type: 'github.git' as const, token: 'fixture-secret' };
    await receiver.receive({ ...base, id: 'a', machineId: 'other' });
    await receiver.receive({ ...base, id: 'b', operation: 'shell' });
    await receiver.receive({ ...base, id: 'c', command: 'echo secret' });
    for (const patch of [{ repository: 'org/other' }, { spaceId: 'other' }, { actorUserId: 'other' }]) {
        await receiver.receive({ ...base, id: crypto.randomUUID(), ...patch });
    }
    expect(operations).toBe(0);
    expect(responses).toHaveLength(3);
    expect(JSON.stringify(responses)).not.toContain('fixture-secret');
    expect(responses.every(response => (response as { ok: boolean }).ok === false)).toBe(true);
    receiver.disconnect();
});
test('disconnect rejects pending request and replacement session cannot replay; timeout never retries', async () => {
    let sends = 0;
    const channel = new EphemeralGitChannel(
        scope,
        () => {
            sends++;
            return true;
        },
        10
    );
    await expect(channel.execute({ ...scope, machineId: 'other' }, 'fixture-secret')).rejects.toMatchObject({
        code: 'forbidden',
    });
    expect(sends).toBe(0);
    const pending = channel.execute(scope, 'fixture-secret');
    channel.receive({ type: 'github.git.result', id: 'other-session-id', ok: true });
    await expect(pending).rejects.toMatchObject({ code: 'forbidden' });
    expect(sends).toBe(1);
    const second = channel.execute(scope, 'fixture-secret');
    channel.disconnect();
    await expect(second).rejects.toMatchObject({ code: 'forbidden' });
    await expect(channel.execute(scope, 'fixture-secret')).rejects.toMatchObject({ code: 'forbidden' });
    expect(sends).toBe(2);
});
test('worker disconnect aborts active execution and suppresses results', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const responses: unknown[] = [];
    let started!: () => void;
    const begin = new Promise<void>(resolve => {
        started = resolve;
    });
    const receiver = new EphemeralGitReceiver(
        scope,
        async () => async (_token, signal) => {
            started();
            await gate;
            expect(signal.aborted).toBe(true);
        },
        response => responses.push(response)
    );
    const pending = receiver.receive({ ...scope, type: 'github.git', id: 'once', token: 'fixture-secret' });
    await begin;
    receiver.disconnect();
    release();
    await pending;
    expect(responses).toEqual([]);
});

test('real authenticated worker socket executes without durable credential envelopes', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { BackendStore } = await import('../src/backend/store');
    const { BackendGitHub } = await import('../src/backend/github');
    const { BackendClientTrust } = await import('../src/backend/clientTrust');
    const { BackendMachines } = await import('../src/backend/machines');
    const { startBackend } = await import('../src/backend/server');
    const { BackendTasks } = await import('../src/backend/tasks');
    const { WorkerStore } = await import('../src/backend/worker/store');
    const { BackendWorker } = await import('../src/backend/worker/worker');
    const { pairWithBackend } = await import('../src/backend/worker/pair');
    const directory = mkdtempSync(join(tmpdir(), 'git-channel-'));
    const store = await BackendStore.openSqlite(join(directory, 'backend'));
    const raw = new Database(join(directory, 'backend', 'backend.sqlite'));
    const local = new WorkerStore(join(directory, 'worker'));
    const b = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, b.client.principal, b.team.id, 'Space'));
    let ran = 0;
    let revoked = 0;
    const server = startBackend(store, {
        githubIssuer: {
            async withToken(_input, use) {
                try {
                    return await use('fixture-secret');
                } finally {
                    revoked++;
                }
            },
        },
    });
    const worker = new BackendWorker(local, {
        githubResolve: async received => {
            expect(received.spaceId).toBe(space.id);
            expect(received.actorUserId).toBe(b.user.id);
            expect(received.repository).toBe('org/repo');
            return async token => {
                expect(token).toBe('fixture-secret');
                ran++;
            };
        },
    });
    try {
        const machines = new BackendMachines(store);
        const paired = await pairWithBackend(local, {
            url: `http://127.0.0.1:${server.port}`,
            code: (await store.db.write(tx => machines.createPairing(tx, b.client.principal))).code,
        });
        const tasks = new BackendTasks(store);
        const folder = await store.db.write(tx =>
            tasks.createFolder(tx, b.client.principal, space.id, {
                name: 'Repo',
                gitUrl: 'https://github.com/org/repo.git',
            })
        );
        raw.run(
            'INSERT INTO machine_chats (id,spaceId,machineId,projectId,ownerUserId,runStatus,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?)',
            ['chat', space.id, paired.machine.id, '', b.user.id, null, Date.now(), Date.now()]
        );
        const github = new BackendGitHub(store);
        await store.db.write(tx => github.bindInstallation(tx, b.admin.principal, 1, b.team.id));
        await store.db.write(tx =>
            github.put(tx, b.client.principal, space.id, {
                repository: 'org/repo',
                installationId: 1,
                repositoryId: 2,
                operations: ['push'],
                revision: 0,
            })
        );
        const operation = {
            identity: 'team',
            repository: 'org/repo',
            machineId: paired.machine.id,
            operation: 'push',
            chatId: 'chat',
            folderId: folder.id,
        };
        const invoke = (token: string, selection: unknown) =>
            fetch(`http://127.0.0.1:${server.port}/v1/spaces/${space.id}/github/execute`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-clowdy-backend-protocol': '1',
                    'content-type': 'application/json',
                },
                body: JSON.stringify(selection),
            });
        for (const patch of [
            { machineId: 'other-machine' },
            { repository: 'org/other' },
            { folderId: 'other-folder' },
        ]) {
            expect((await invoke(b.client.token, { ...operation, ...patch })).status).toBe(403);
        }
        const colleague = await store.db.write(tx => store.createUser(tx, b.admin.principal, 'Other member'));
        await store.db.write(tx => store.setMembership(tx, b.admin.principal, b.team.id, colleague.user.id, 'member'));
        expect((await invoke(colleague.credential.token, operation)).status).toBe(404);
        expect(revoked).toBe(0);
        worker.start();
        const deadline = Date.now() + 2000;
        while (!worker.connected(store.backendId)) {
            if (Date.now() > deadline) throw new Error('No worker connection');
            await Bun.sleep(5);
        }
        // A signed-in client the owner has not approved for remote access runs nothing on the machine.
        expect((await invoke(b.client.token, operation)).status).toBe(403);
        expect(ran).toBe(0);
        await store.db.write(tx =>
            machines.update(tx, b.client.principal, paired.machine.id, { controllerRequired: true }, false)
        );
        expect((await invoke(b.client.token, operation)).status).toBe(403);
        expect(ran).toBe(0);
        await store.db.write(async tx => {
            const trust = new BackendClientTrust(store);
            const credentialId = await store.credentialId(tx, b.client.token);
            const request = await trust.request(tx, b.user.id, credentialId, { name: 'Client' });
            const code = await trust.physicalCode(tx, local.membership(store.backendId)!.token, request.id);
            expect(await trust.confirm(tx, b.user.id, credentialId, request.id, code.code)).toBe(true);
        });
        const response = await invoke(b.client.token, operation);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true });
        expect(ran).toBe(1);
        expect(revoked).toBe(1);
        expect(raw.query('SELECT COUNT(*) AS count FROM machine_requests').get()).toEqual({ count: 0 });
        expect(local.db.query('SELECT COUNT(*) AS count FROM receipts').get()).toEqual({ count: 0 });
    } finally {
        worker.stop();
        server.stop(true);
        local.close();
        raw.close();
        await store.close();
        rmSync(directory, { recursive: true, force: true });
    }
});

test('EphemeralGitReceiver evicts old seen IDs past 1024 calls and channel timeout aligns with Team Git', async () => {
    expect(DEFAULT_EPHEMERAL_GIT_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
    expect(() => new EphemeralGitChannel(scope, () => true, 120_000)).not.toThrow();
    expect(() => new EphemeralGitChannel(scope, () => true, MAX_EPHEMERAL_GIT_TIMEOUT_MS)).not.toThrow();
    expect(() => new EphemeralGitChannel(scope, () => true, MAX_EPHEMERAL_GIT_TIMEOUT_MS + 1)).toThrow();

    let operations = 0;
    const responses: { id: string; ok: boolean }[] = [];
    const receiver = new EphemeralGitReceiver(
        scope,
        async () => async () => {
            operations++;
        },
        response => responses.push({ id: response.id, ok: response.ok })
    );
    const base = { ...scope, type: 'github.git' as const, token: 'fixture-secret' };
    for (let i = 0; i < 1030; i++) {
        await receiver.receive({ ...base, id: `req-${i}` });
    }
    expect(operations).toBe(1030);
    expect(responses).toHaveLength(1030);
    expect(responses.every(r => r.ok)).toBe(true);
    // Recent duplicate IDs remain deduplicated.
    await receiver.receive({ ...base, id: 'req-1029' });
    expect(operations).toBe(1030);
    receiver.disconnect();
});
