import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendClientTrust } from '../src/backend/clientTrust';
import { BackendGitHub } from '../src/backend/github';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { workerGitResolver } from '../src/backend/worker/github';
import { pairWithBackend } from '../src/backend/worker/pair';
import { WorkerSpaceEnsurer } from '../src/backend/worker/spaceEnsure';
import { WorkerSpaceFolders } from '../src/backend/worker/spaceFolders';
import { WorkerStore } from '../src/backend/worker/store';
import { createWorkerTunnelHandler } from '../src/backend/worker/tunnel';
import { BackendWorker } from '../src/backend/worker/worker';
import { cleanTempDirs, makeRepo, startHarness, tempDir } from './helpers';

afterAll(cleanTempDirs);

test('team repository onboarding through space ensure uses scoped clone lease cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'github-onboarding-'));
    const store = await BackendStore.openSqlite(join(dir, 'backend'));
    const raw = new Database(join(dir, 'backend', 'backend.sqlite'));
    const local = new WorkerStore(join(dir, 'worker'));
    const b = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, b.client.principal, b.team.id, 'Space'));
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
    const managed = join(dir, 'managed');
    const ensurer = new WorkerSpaceEnsurer(
        h.daemon.services,
        local,
        managed,
        new WorkerSpaceFolders(h.daemon.services, local, { home: dir })
    );
    const resolve = workerGitResolver(
        h.daemon.services,
        local,
        join(dir, 'credentials'),
        async input => {
            expect(input.operation).toBe('clone');
            expect(input.token).toBe('fixture-secret');
            expect(raw.query('SELECT COUNT(*) AS count FROM machine_requests').get()).toEqual({ count: 0 });
            expect(Bun.spawnSync(['git', 'clone', '--', origin, input.mapping.cloneDestination!]).exitCode).toBe(0);
            expect(
                Bun.spawnSync(['git', 'remote', 'set-url', 'origin', 'https://github.com/org/repo.git'], {
                    cwd: input.mapping.cloneDestination!,
                }).exitCode
            ).toBe(0);
            events.push(input.operation);
        },
        managed
    );
    const worker = new BackendWorker(local, {
        workspaceFetch: createWorkerTunnelHandler(h.daemon.services, local, (req, actor) =>
            h.daemon.services.store ? Promise.resolve(new Response('ok')) : Promise.resolve(new Response('ok'))
        ),
        spaceEnsure: (membership, payload) => ensurer.ensure(membership, payload),
        githubResolve: resolve,
    });
    try {
        const machines = new BackendMachines(store);
        const paired = await pairWithBackend(local, {
            url: `http://127.0.0.1:${server.port}`,
            code: (await store.db.write(tx => machines.createPairing(tx, b.client.principal))).code,
        });
        await store.db.write(async tx => {
            await machines.update(tx, b.client.principal, paired.machine.id, { controllerRequired: true }, false);
            const trust = new BackendClientTrust(store);
            const credentialId = await store.credentialId(tx, b.client.token);
            const request = await trust.request(tx, b.user.id, credentialId, { name: 'Onboarding client' });
            const code = await trust.physicalCode(tx, local.membership(store.backendId)!.token, request.id);
            expect(await trust.confirm(tx, b.user.id, credentialId, request.id, code.code)).toBe(true);
        });
        const tasks = new BackendTasks(store);
        const folder = await store.db.write(tx =>
            tasks.createFolder(tx, b.client.principal, space.id, {
                name: 'Repo',
                gitUrl: 'https://github.com/org/repo.git',
            })
        );
        const github = new BackendGitHub(store);
        await store.db.write(tx => github.bindInstallation(tx, b.admin.principal, 1, b.team.id));
        await store.db.write(tx =>
            github.put(tx, b.client.principal, space.id, {
                repository: 'org/repo',
                installationId: 1,
                repositoryId: 2,
                operations: [],
                revision: 0,
            })
        );
        const invoke = (token: string, identities?: Record<string, 'team' | 'personal'>) =>
            fetch(`http://127.0.0.1:${server.port}/v1/machines/${paired.machine.id}/spaces/${space.id}/ensure`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-clowdy-backend-protocol': '1',
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ gitIdentities: identities }),
            });
        worker.start();
        const deadline = Date.now() + 2000;
        while (!worker.connected(store.backendId)) {
            if (Date.now() > deadline) throw new Error('No worker');
            await Bun.sleep(5);
        }
        // Without clone permission on the Space grant, team clone is refused.
        expect((await invoke(b.client.token, { [folder.id]: 'team' })).status).toBe(403);
        expect(events).toEqual([]);

        await store.db.write(tx =>
            github.put(tx, b.client.principal, space.id, {
                repository: 'org/repo',
                installationId: 1,
                repositoryId: 2,
                operations: ['clone'],
                revision: 1,
            })
        );
        const [first, second] = await Promise.all([
            invoke(b.client.token, { [folder.id]: 'team' }),
            invoke(b.client.token, { [folder.id]: 'team' }),
        ]);
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        const ensured1 = (await first.json()) as { projectId: string };
        const ensured2 = (await second.json()) as { projectId: string };
        expect(ensured1.projectId).toBeTruthy();
        expect(ensured2.projectId).toBe(ensured1.projectId);
        expect(events).toEqual(['clone']);
        expect(local.folderLinks(store.backendId, space.id)).toHaveLength(1);
    } finally {
        worker.stop();
        await h.stop();
        server.stop(true);
        local.close();
        raw.close();
        await store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
