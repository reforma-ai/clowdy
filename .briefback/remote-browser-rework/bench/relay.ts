/** A disposable backend and an enrolled worker with latency on both hops: client to relay, and relay to worker. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { workerStoreFor } from '../../../apps/daemon/src/backend/client';
import { BackendClientTrust } from '../../../apps/daemon/src/backend/clientTrust';
import { BackendMachines } from '../../../apps/daemon/src/backend/machines';
import { startBackend } from '../../../apps/daemon/src/backend/server';
import { BackendStore } from '../../../apps/daemon/src/backend/store';
import { WorkerStore } from '../../../apps/daemon/src/backend/worker/store';
import { getProject } from '../../../apps/daemon/src/db/projects';
import { openFolder } from '../../../apps/daemon/test/fs-helpers';
import { startHarness } from '../../../apps/daemon/test/helpers';
import { delayLink } from './link';

export async function relay(delayMs: number, bytesPerSecond = 0, options: Parameters<typeof startHarness>[1] = {}) {
    const store = await BackendStore.openSqlite(mkdtempSync(join(tmpdir(), 'bench-relay-')));
    const { client, user, team } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, client.principal, team.id, 'Main'));
    const server = startBackend(store, { web: { respond: () => undefined } });
    const workerLink = await delayLink(server.port!, delayMs, bytesPerSecond);
    const clientLink = await delayLink(server.port!, delayMs, bytesPerSecond);
    const h = await startHarness({}, options);
    const machines = new BackendMachines(store);
    const code = (await store.db.write(tx => machines.createPairing(tx, client.principal))).code;
    const paired = await h.fetch('/v1/backend-worker/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: `http://127.0.0.1:${workerLink.port}`, code, name: 'Bench' }),
    });
    if (!paired.ok) throw new Error(`Pairing failed: ${await paired.text()}`);
    const { machine } = (await paired.json()) as { machine: { id: string } };
    await store.db.write(async tx => {
        await machines.update(tx, client.principal, machine.id, { controllerRequired: true }, false);
        const trust = new BackendClientTrust(store);
        const credentialId = await store.credentialId(tx, client.token);
        const request = await trust.request(tx, user.id, credentialId, { name: 'Bench client' });
        const workerStore = new WorkerStore(h.config.dataDir);
        const worker = workerStore.membership(store.backendId)!;
        workerStore.close();
        const physical = await trust.physicalCode(tx, worker.token, request.id);
        await trust.confirm(tx, user.id, credentialId, request.id, physical.code);
    });
    const { project } = openFolder(h);
    workerStoreFor(h.config.dataDir).link(project.id, store.backendId, space.id);
    const base = `http://127.0.0.1:${clientLink.port}`;
    const remote = (path: string, method = 'GET', body?: object) =>
        fetch(`${base}/v1/machines/${machine.id}/daemon/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${client.token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: body && JSON.stringify(body),
        });
    for (let i = 0; !(await remote('health')).ok; i++) {
        if (i > 100) throw new Error('The bench worker did not connect');
        await Bun.sleep(50);
    }
    return {
        h,
        base,
        relayUrl: `http://127.0.0.1:${server.port}`,
        token: client.token,
        machineId: machine.id,
        projectId: project.id,
        folderId: getProject(h.store.db, project.id)!.folders[0].id,
        links: { worker: workerLink, client: clientLink },
        remote,
        async close() {
            await h.stop();
            await server.stop(true);
            workerLink.close();
            clientLink.close();
            store.close();
        },
    };
}
