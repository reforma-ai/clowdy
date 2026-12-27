import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { BackendClientTrust } from '../../../../apps/daemon/src/backend/clientTrust';
import { BackendMachines } from '../../../../apps/daemon/src/backend/machines';
import { startBackend } from '../../../../apps/daemon/src/backend/server';
import { BackendStore } from '../../../../apps/daemon/src/backend/store';

const stateDir = process.env.STATE_DIR ?? '/state';
const certPath = process.env.TLS_CERT ?? '/certs/relay.crt';
const keyPath = process.env.TLS_KEY ?? '/certs/relay.key';
const port = Number(process.env.RELAY_PORT ?? '8443');

mkdirSync('/tmp/relay-db', { recursive: true });
const store = await BackendStore.openSqlite('/tmp/relay-db');
const boot = (await store.db.write(tx => store.bootstrap(tx)))!;
const machines = new BackendMachines(store);
const trust = new BackendClientTrust(store);

const space = await store.db.write(tx => store.createSpace(tx, boot.client.principal, boot.team.id, 'CloudBrowser'));
// Second approved client credential for Alice (used after revoking aliceToken1).
const aliceClient2 = await store.db.write(tx =>
    store.issue(tx, { backendId: store.backendId, kind: 'client', userId: boot.user.id })
);
// Third credential for Alice that stays unapproved for client-trust rejection checks.
const aliceUntrusted = await store.db.write(tx =>
    store.issue(tx, { backendId: store.backendId, kind: 'client', userId: boot.user.id })
);

// Non-owner member Bob in the same organization with his own approved client trust.
const bob = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Bob'));
await store.db.write(tx => store.setMembership(tx, boot.admin.principal, boot.team.id, bob.user.id, 'member'));
await store.db.write(async tx => {
    const pairing = await machines.createPairing(tx, bob.credential.principal);
    const bobHost = await machines.pair(tx, {
        code: pairing.code,
        machineKey: crypto.randomUUID(),
        name: 'Bob Own Host',
        platform: 'linux',
        arch: process.arch,
    });
    const bobCredId = await store.credentialId(tx, bob.credential.token);
    const pending = await trust.request(tx, bob.user.id, bobCredId, { name: 'Bob Client' });
    const code = await trust.physicalCode(tx, bobHost.credential.token, pending.id);
    const confirmed = await trust.confirm(tx, bob.user.id, bobCredId, pending.id, code.code);
    if (!confirmed) throw new Error('Failed to confirm Bob client trust');
});

const workerAPairing = await store.db.write(tx => machines.createPairing(tx, boot.client.principal));
const legacyPairing = await store.db.write(tx => machines.createPairing(tx, boot.client.principal));

const server = startBackend(store, {
    hostname: '0.0.0.0',
    port,
    tls: {
        cert: readFileSync(certPath, 'utf8'),
        key: readFileSync(keyPath, 'utf8'),
    },
    allowedHosts: ['relay.clowdy.test', '127.0.0.1', 'localhost'],
});

writeFileSync(
    join(stateDir, 'relay-bootstrap.json'),
    JSON.stringify(
        {
            backendId: store.backendId,
            spaceId: space.id,
            workerAPairingCode: workerAPairing.code,
            legacyPairingCode: legacyPairing.code,
        },
        null,
        2
    ),
    { mode: 0o600 }
);

// Wait for both workers to pair and save their worker credentials, then require controller trust and confirm Alice's two clients.
async function waitForFile(filePath: string, timeoutMs = 20_000): Promise<Record<string, string>> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>;
        } catch {
            await Bun.sleep(50);
        }
    }
    throw new Error(`Timed out waiting for ${filePath}`);
}

const workerA = await waitForFile(join(stateDir, 'worker-a.json'));
const workerLegacy = await waitForFile(join(stateDir, 'worker-legacy.json'));

await store.db.write(async tx => {
    await machines.update(tx, boot.client.principal, workerA.machineId!, { controllerRequired: true }, false);
    await machines.update(tx, boot.client.principal, workerLegacy.machineId!, { controllerRequired: true }, false);
    // First client bootstraps via physical worker code; second client is confirmed by the first trusted client.
    const cred1Id = await store.credentialId(tx, boot.client.token);
    const req1 = await trust.request(tx, boot.user.id, cred1Id, { name: 'Alice Desktop 1' });
    const code1 = await trust.physicalCode(tx, workerA.workerToken!, req1.id);
    if (!(await trust.confirm(tx, boot.user.id, cred1Id, req1.id, code1.code))) {
        throw new Error('Failed to confirm Alice client 1 trust');
    }

    const cred2Id = await store.credentialId(tx, aliceClient2.token);
    const req2 = await trust.request(tx, boot.user.id, cred2Id, { name: 'Alice Desktop 2' });
    const code2 = await trust.code(tx, boot.user.id, cred1Id, req2.id);
    if (!(await trust.confirm(tx, boot.user.id, cred2Id, req2.id, code2.code))) {
        throw new Error('Failed to confirm Alice client 2 trust');
    }
});

writeFileSync(
    join(stateDir, 'relay-ready.json'),
    JSON.stringify(
        {
            backendId: store.backendId,
            machineId: workerA.machineId,
            legacyMachineId: workerLegacy.machineId,
            aliceToken: boot.client.token,
            aliceToken2: aliceClient2.token,
            aliceUntrustedToken: aliceUntrusted.token,
            bobToken: bob.credential.token,
            adminToken: boot.admin.token,
        },
        null,
        2
    ),
    { mode: 0o600 }
);

console.log(`Relay ready on :${server.port} backend=${store.backendId} machine=${workerA.machineId}`);

const shutdown = async () => {
    await server.stop(true);
    await store.close();
    process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
