import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { BackendClientTrust, clientIdentity, clientTrustApproved, clientTrustEpoch } from '../src/backend/clientTrust';
import { BackendMachines } from '../src/backend/machines';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'client-trust-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store),
        trust = new BackendClientTrust(store),
        machines = new BackendMachines(store);
    const userId = local.user.id;
    const credentialId = await store.db.read(tx => store.credentialId(tx, local.client.token));
    const paired = await store.db.write(async tx => {
        const pairing = await machines.createPairing(tx, local.client.principal);
        return await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Anchor',
            platform: 'linux',
            arch: 'arm64',
        });
    });
    return { store, local, auth, trust, machines, userId, credentialId, paired };
}

test('only the enrolled anchor can bootstrap; codes bind to the requesting identity and cannot be reused', async () => {
    const f = await fixture();
    const { store, trust, userId, credentialId, paired } = f;
    const request = await store.db.write(tx =>
        trust.request(tx, userId, credentialId, { name: 'Desktop', numberMatch: true })
    );
    expect(request).not.toHaveProperty('numberMatch');
    await expect(store.db.write(tx => trust.physicalCode(tx, f.local.client.token, request.id))).rejects.toThrow();
    const code = await store.db.write(tx => trust.physicalCode(tx, paired.credential.token, request.id, true));
    await expect(
        store.db.write(tx => trust.physicalCode(tx, paired.credential.token, request.id, true))
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await store.db.write(tx => trust.confirm(tx, userId, credentialId, request.id, 'ZZZZ-ZZZZ'))).toBe(false);
    const other = await store.db.write(tx => store.createUser(tx, f.local.admin.principal, 'Other'));
    const otherId = await store.db.read(tx => store.credentialId(tx, other.credential.token));
    await expect(
        store.db.write(tx => trust.confirm(tx, other.user.id, otherId, request.id, code.code))
    ).rejects.toThrow();
    expect(await store.db.write(tx => trust.confirm(tx, userId, credentialId, request.id, code.code))).toBe(true);
    expect(await store.db.read(tx => clientTrustApproved(tx, userId, credentialId))).toBe(true);
    await expect(
        store.db.write(tx => trust.confirm(tx, userId, credentialId, request.id, code.code))
    ).rejects.toThrow();
});

test('only the same account on the first anchored worker can silently confirm a native desktop session', async () => {
    const { store, trust, auth, machines, local, userId, credentialId, paired } = await fixture();
    const anotherMachine = await store.db.write(async tx => {
        const pairing = await machines.createPairing(tx, local.client.principal);
        return machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Other machine',
            platform: 'darwin',
            arch: 'arm64',
        });
    });
    const anotherUser = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Other account'));
    const browser = await store.db.write(tx => auth.openSession(tx, userId, 'https://example.test'));
    const browserId = await store.db.read(tx => store.credentialId(tx, browser.apiToken));
    const confirm = (machineToken: string, desktopToken: string) =>
        store.db.write(tx => trust.confirmLocalDesktop(tx, machineToken, desktopToken, 'This desktop'));

    expect(await store.db.read(tx => trust.status(tx, userId, credentialId))).toMatchObject({
        bootstrapMachineId: paired.machine.id,
        trusted: false,
    });
    expect(await store.db.read(tx => trust.status(tx, userId, browserId))).not.toHaveProperty('bootstrapMachineId');
    expect(await store.db.read(tx => trust.physicalRequests(tx, paired.credential.token))).toEqual({
        available: true,
        requests: [],
    });
    await expect(confirm(anotherMachine.credential.token, local.client.token)).rejects.toThrow();
    await expect(confirm(paired.credential.token, anotherUser.credential.token)).rejects.toThrow();
    await expect(confirm(paired.credential.token, browser.apiToken)).rejects.toThrow();
    await expect(confirm(local.client.token, local.client.token)).rejects.toThrow();

    const browserRequest = await store.db.write(tx => trust.request(tx, userId, browserId));
    await store.db.write(tx => trust.revoke(tx, userId, browserId, browserRequest.clientId));
    await store.db.write(tx => trust.request(tx, userId, browserId));
    await store.db.write(tx => auth.revoke(tx, userId, browser.id));
    await store.db.write(tx => trust.request(tx, userId, credentialId));
    expect(await confirm(paired.credential.token, local.client.token)).toEqual({ confirmed: true });
    expect(await confirm(paired.credential.token, local.client.token)).toEqual({ confirmed: true });
    const status = await store.db.read(tx => trust.status(tx, userId, credentialId));
    expect(status).toMatchObject({ requests: [], trusted: true });
    const next = await store.db.write(tx => store.issue(tx, local.client.principal));
    expect(await confirm(paired.credential.token, next.token)).toEqual({ confirmed: false });
    await store.db.write(tx => trust.revoke(tx, userId, credentialId, status.id));
    expect(await confirm(paired.credential.token, local.client.token)).toEqual({ confirmed: false });
    expect(await confirm(paired.credential.token, next.token)).toEqual({ confirmed: false });
    const request = await store.db.write(tx => trust.request(tx, userId, credentialId));
    const code = await store.db.write(tx => trust.physicalCode(tx, paired.credential.token, request.id));
    expect(await store.db.write(tx => trust.confirm(tx, userId, credentialId, request.id, code.code))).toBe(true);
});

test('browser trust survives bearer renewal and revocation invalidates outstanding approvals and epochs', async () => {
    const { store, auth, trust, userId, paired } = await fixture();
    const session = await store.db.write(tx => auth.openSession(tx, userId, 'https://example.test'));
    const firstId = await store.db.read(tx => store.credentialId(tx, session.apiToken));
    const request = await store.db.write(tx => trust.request(tx, userId, firstId));
    const code = await store.db.write(tx => trust.physicalCode(tx, paired.credential.token, request.id));
    await store.db.write(tx => trust.confirm(tx, userId, firstId, request.id, code.code));
    const renewed = await store.db.write(tx => auth.issueSessionToken(tx, userId, session.id, session.expiresAt));
    const renewedId = await store.db.read(tx => store.credentialId(tx, renewed));
    expect(await store.db.read(tx => clientTrustApproved(tx, userId, renewedId))).toBe(true);
    const desktop = await store.db.write(tx => store.issue(tx, { backendId: store.backendId, kind: 'client', userId }));
    const desktopId = await store.db.read(tx => store.credentialId(tx, desktop.token));
    const pending = await store.db.write(tx => trust.request(tx, userId, desktopId));
    const approval = await store.db.write(tx => trust.code(tx, userId, renewedId, pending.id));
    const epoch = await store.db.read(tx => clientTrustEpoch(tx, userId, renewedId));
    const id = await store.db.read(tx => clientIdentity(tx, userId, renewedId));
    await store.db.write(tx => trust.revoke(tx, userId, renewedId, id));
    expect(await store.db.read(tx => clientTrustEpoch(tx, userId, renewedId))).toBe(-1);
    await expect(
        store.db.write(tx => trust.confirm(tx, userId, desktopId, pending.id, approval.code))
    ).rejects.toThrow();
    const newRequest = await store.db.write(tx => trust.request(tx, userId, renewedId));
    const newCode = await store.db.write(tx => trust.physicalCode(tx, paired.credential.token, newRequest.id));
    await store.db.write(tx => trust.confirm(tx, userId, renewedId, newRequest.id, newCode.code));
    expect(await store.db.read(tx => clientTrustEpoch(tx, userId, renewedId))).toBeGreaterThan(epoch);
    await store.db.write(tx => auth.revoke(tx, userId, session.id));
    expect(await store.db.read(tx => clientTrustApproved(tx, userId, renewedId))).toBe(false);
});

test('expiry and verified email recovery bind to the pending client and cannot follow an email change', async () => {
    const { store, trust, userId, credentialId, paired } = await fixture();
    const request = await store.db.write(tx => trust.request(tx, userId, credentialId));
    await expect(store.db.write(tx => trust.recovery(tx, userId, credentialId, request.id))).rejects.toThrow();
    await store.db.write(tx =>
        tx.execute(`INSERT INTO account_emails VALUES ($1,$2,$3)`, [userId, 'verified@example.test', Date.now()])
    );
    await store.db.write(tx => tx.execute(`UPDATE users SET preferred_locale='ru' WHERE id=$1`, [userId]));
    const mail = await store.db.write(tx =>
        trust.recovery(tx, userId, credentialId, request.id, 'https://cloud.clowdy.app')
    );
    const code = mail.text.match(/[A-Z2-9]{4}-[A-Z2-9]{4}/)![0];
    expect(mail.to).toBe('verified@example.test');
    expect(mail.html).toContain('Подтвердите удалённый доступ');
    expect(mail.html).toContain(`>${code}</p>`);
    await expect(
        store.db.write(tx => trust.physicalCode(tx, paired.credential.token, request.id, true))
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(mail.html).toContain('https://cloud.clowdy.app');
    await store.db.write(tx =>
        tx.execute(`UPDATE account_emails SET email=$1 WHERE "userId"=$2`, ['changed@example.test', userId])
    );
    expect(await store.db.write(tx => trust.confirm(tx, userId, credentialId, request.id, code))).toBe(false);
    await store.db.write(tx => tx.execute(`UPDATE client_trust_requests SET "expiresAt"=0 WHERE id=$1`, [request.id]));
    await expect(store.db.write(tx => trust.confirm(tx, userId, credentialId, request.id, code))).rejects.toThrow();
});

test('removing the anchor cannot promote a freshly enrolled host; verified recovery can repin it', async () => {
    const { store, trust, machines, local, userId, credentialId, paired } = await fixture();
    await store.db.write(tx => machines.revoke(tx, local.client.principal, paired.machine.id));
    const replacement = await store.db.write(async tx => {
        const pairing = await machines.createPairing(tx, local.client.principal);
        return await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Replacement',
            platform: 'linux',
            arch: 'arm64',
        });
    });
    const request = await store.db.write(tx => trust.request(tx, userId, credentialId));
    expect(await store.db.write(tx => trust.physicalRequests(tx, replacement.credential.token))).toEqual({
        requests: [],
    });
    await expect(
        store.db.write(tx => trust.physicalCode(tx, replacement.credential.token, request.id))
    ).rejects.toThrow();
    await store.db.write(tx =>
        tx.execute(`INSERT INTO account_emails VALUES ($1,$2,$3)`, [userId, 'recovery@example.test', Date.now()])
    );
    const mail = await store.db.write(tx => trust.recovery(tx, userId, credentialId, request.id));
    const code = mail.text.match(/[A-Z2-9]{4}-[A-Z2-9]{4}/)![0];
    expect(await store.db.write(tx => trust.confirm(tx, userId, credentialId, request.id, code))).toBe(true);
    const anchor = await store.db.read(tx =>
        tx.one<{ machineId: string }>(`SELECT "machineId" FROM client_trust_anchors WHERE "userId"=$1`, [userId])
    );
    expect(anchor?.machineId).toBe(replacement.machine.id);
});

test('signing out an approving client invalidates the code it already issued', async () => {
    const { store, auth, trust, userId, credentialId, paired } = await fixture();
    const session = await store.db.write(tx => auth.openSession(tx, userId, 'https://example.test'));
    const browserId = await store.db.read(tx => store.credentialId(tx, session.apiToken));
    const initial = await store.db.write(tx => trust.request(tx, userId, browserId));
    const physical = await store.db.write(tx => trust.physicalCode(tx, paired.credential.token, initial.id));
    await store.db.write(tx => trust.confirm(tx, userId, browserId, initial.id, physical.code));
    const request = await store.db.write(tx => trust.request(tx, userId, credentialId));
    const issued = await store.db.write(tx => trust.code(tx, userId, browserId, request.id));
    await store.db.write(tx => auth.revoke(tx, userId, session.id));
    try {
        expect(await store.db.write(tx => trust.confirm(tx, userId, credentialId, request.id, issued.code))).toBe(
            false
        );
    } catch (error) {
        expect((error as Error).message).toContain('invalid or expired');
    }
});

test('v33 migration skips removed historical hosts and pins the oldest enrolled worker without granting trust', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'client-trust-upgrade-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    let store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const machines = new BackendMachines(store);
    const paired = await store.db.write(async tx => {
        const pairing = await machines.createPairing(tx, local.client.principal);
        return await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Existing',
            platform: 'linux',
            arch: 'arm64',
        });
    });
    await store.db.write(tx => machines.revoke(tx, local.client.principal, paired.machine.id));
    await store.db.write(tx =>
        tx.execute(
            `INSERT INTO machines (id,"machineKey",name,"ownerUserId",platform,arch,"createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [crypto.randomUUID(), crypto.randomUUID(), 'Missing worker credential', local.user.id, 'linux', 'arm64', 1]
        )
    );
    const active = await store.db.write(async tx => {
        const pairing = await machines.createPairing(tx, local.client.principal);
        return await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Active',
            platform: 'linux',
            arch: 'arm64',
        });
    });
    await store.close();
    const raw = new Database(join(directory, 'backend.sqlite'));
    raw.exec(
        'DROP TABLE client_trust_requests; DROP TABLE client_trust; DROP TABLE client_trust_anchors; DROP TABLE session_metadata; PRAGMA user_version=33'
    );
    raw.close();
    store = await BackendStore.openSqlite(directory);
    const anchor = await store.db.read(tx =>
        tx.one<{ machineId: string }>(`SELECT "machineId" FROM client_trust_anchors WHERE "userId"=$1`, [local.user.id])
    );
    expect(anchor?.machineId).toBe(active.machine.id);
    expect((await store.db.read(tx => store.authenticate(tx, active.credential.token))).kind).toBe('worker');
    const id = await store.db.read(tx => store.credentialId(tx, local.client.token));
    expect(await store.db.read(tx => clientTrustApproved(tx, local.user.id, id))).toBe(false);
});

test('re-enrolling the same client-provided machine key cannot replace the physical anchor credential', async () => {
    const { store, trust, machines, local, userId, credentialId, paired } = await fixture();
    const machine = (await store.db.read(tx =>
        tx.one<{ machineKey: string }>(`SELECT "machineKey" FROM machines WHERE id=$1`, [paired.machine.id])
    ))!;
    const request = await store.db.write(tx => trust.request(tx, userId, credentialId));
    const before = await store.db.write(tx => trust.physicalCode(tx, paired.credential.token, request.id));
    const reenrolled = await store.db.write(async tx => {
        const pairing = await machines.createPairing(tx, local.client.principal);
        return await machines.pair(tx, {
            code: pairing.code,
            machineKey: machine.machineKey,
            name: 'New host',
            platform: 'linux',
            arch: 'arm64',
        });
    });
    expect(reenrolled.machine.id).toBe(paired.machine.id);
    await expect(
        store.db.write(tx => trust.physicalCode(tx, reenrolled.credential.token, request.id))
    ).rejects.toThrow();
    expect(await store.db.write(tx => trust.confirm(tx, userId, credentialId, request.id, before.code))).toBe(false);
});

test('explicit enrollment remote access is atomic, survives omitted settings and never approves a client', async () => {
    const f = await fixture();
    const machineKey = crypto.randomUUID();
    const enroll = async (remoteAccess?: unknown) =>
        f.store.db.write(async tx => {
            const pairing = await f.machines.createPairing(tx, f.local.client.principal);
            return f.machines.pair(tx, {
                code: pairing.code,
                machineKey,
                name: 'Linux remote host',
                platform: 'linux',
                arch: 'arm64',
                ...(remoteAccess === undefined ? {} : { remoteAccess }),
            });
        });
    const paired = await enroll(true);
    const view = () =>
        f.store.db.read(tx => f.machines.get(tx, f.local.client.principal, paired.machine.id, false, f.credentialId));
    expect(await view()).toMatchObject({ controllerRequired: true, workspace: { access: 'none' } });
    const again = await enroll();
    expect(again.machine.id).toBe(paired.machine.id);
    expect((await view()).controllerRequired).toBe(true);
    expect(await f.store.db.read(tx => clientTrustApproved(tx, f.userId, f.credentialId))).toBe(false);
    await enroll(false);
    expect((await view()).controllerRequired).toBe(false);
    await expect(enroll('true')).rejects.toMatchObject({ code: 'invalid' });
    expect((await view()).controllerRequired).toBe(false);
});
