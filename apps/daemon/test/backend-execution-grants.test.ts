import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    isOpaqueClientId,
    WORKSPACE_CONTRACT_REVISION,
    WORKSPACE_EXECUTION_GRANT_VERSION,
} from '@clowdy/protocol';

import { type ActorContext, authenticatedWorkerAuthority, type CloudExecutionGrant } from '../src/actor';
import { BackendAuth } from '../src/backend/auth';
import { BackendClientTrust } from '../src/backend/clientTrust';
import { BackendMachines } from '../src/backend/machines';
import { BackendStore } from '../src/backend/store';
import { WorkerStore } from '../src/backend/worker/store';
import { createWorkerTunnelHandler } from '../src/backend/worker/tunnel';
import { connectWorkspace, type TunnelActor } from '../src/backend/worker/workspace';
import { BackendDaemonTunnel } from '../src/backend/workspace/tunnel';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

import type { WorkerMembership } from '../src/backend/worker/store';
import type { TunnelPeer } from '../src/backend/workspace/authorization';
import type { Services } from '../src/commands';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

interface RawPeerHarness {
    peer: TunnelPeer;
    sent: Record<string, unknown>[];
    closedCode: number | undefined;
}

function makeFakePeer(machineId: string, workspaceToken: string): RawPeerHarness {
    const sent: Record<string, unknown>[] = [];
    let closedCode: number | undefined;
    const peer = {
        data: { machineId, workspaceToken, ready: false },
        send(raw: string | Buffer) {
            if (typeof raw === 'string') sent.push(JSON.parse(raw) as Record<string, unknown>);
            return 1;
        },
        close(code?: number) {
            closedCode = code;
        },
    } as unknown as TunnelPeer;
    return {
        peer,
        sent,
        get closedCode() {
            return closedCode;
        },
    };
}

describe('Cloud worker execution grant authority (CLO-1031)', () => {
    test('mints owner-bound execution grants with private opaque clientId that survive HTTP request finish and viewer detachment, and cleans up on release', async () => {
        const f = await fixture();
        const workerDir = tempDir('eg-worker-');
        const workerStore = new WorkerStore(workerDir);
        cleanup.push(() => workerStore.close());

        // Pair a dedicated worker machine directly with a custom handler so we can inspect `authenticatedWorkerAuthority`
        // inside a real HTTP tunnel request on the disposable enrolled relay.
        const pairCode = (await f.store.db.write(tx => f.machines.createPairing(tx, f.client.principal))).code;
        const paired = await f.store.db.write(tx =>
            f.machines.pair(tx, {
                code: pairCode,
                machineKey: crypto.randomUUID(),
                name: 'Grant Worker',
                platform: 'darwin',
                arch: process.arch,
            })
        );
        await f.store.db.write(tx =>
            f.machines.update(tx, f.client.principal, paired.machine.id, { controllerRequired: true }, false)
        );
        const membership: WorkerMembership = {
            backendId: f.backendId,
            url: f.url,
            machineId: paired.machine.id,
            token: paired.credential.token,
            ca: null,
            createdAt: Date.now(),
        };
        workerStore.saveMembership(membership);
        workerStore.assignProject('prj_1', f.backendId, f.space.id);

        // Issue a 2nd approved Desktop client AND an approved Browser session for the same owner.
        const desktop2 = await f.store.db.write(async tx => {
            const issued = await f.store.issue(tx, { backendId: f.backendId, kind: 'client', userId: f.user.id });
            const trust = new BackendClientTrust(f.store);
            const cred1Id = await f.store.credentialId(tx, f.client.token);
            const cred2Id = await f.store.credentialId(tx, issued.token);
            const req = await trust.request(tx, f.user.id, cred2Id, { name: 'Desktop 2' });
            const code = await trust.code(tx, f.user.id, cred1Id, req.id);
            expect(await trust.confirm(tx, f.user.id, cred2Id, req.id, code.code)).toBe(true);
            return issued.token;
        });
        const browserSession = await f.store.db.write(async tx => {
            const opened = await new BackendAuth(f.store).openSession(tx, f.user.id, 'https://web.example.test');
            const trust = new BackendClientTrust(f.store);
            const cred1Id = await f.store.credentialId(tx, f.client.token);
            const browserCredId = await f.store.credentialId(tx, opened.apiToken);
            const req = await trust.request(tx, f.user.id, browserCredId, { name: 'Web Client' });
            const code = await trust.code(tx, f.user.id, cred1Id, req.id);
            expect(await trust.confirm(tx, f.user.id, browserCredId, req.id, code.code)).toBe(true);
            return opened;
        });

        const capturedActors: ActorContext[] = [];
        const acquiredGrants: CloudExecutionGrant[] = [];
        let lastRequestId: string | undefined;
        let lastChannel: import('../src/backend/worker/executionGrants').WorkerExecutionGrantChannel | undefined;

        const handler = createWorkerTunnelHandler({} as Services, workerStore, async (_req, actor) => {
            capturedActors.push(actor);
            const auth = authenticatedWorkerAuthority(actor);
            if (auth?.acquireExecutionGrant) {
                const grant = await auth.acquireExecutionGrant('prj_1');
                acquiredGrants.push(grant);
            }
            return Response.json({ ok: true });
        });

        const stopWorker = connectWorkspace(membership, async (route, init) => {
            lastRequestId = init.requestId;
            lastChannel = init.executionGrants;
            return handler(route, init);
        });
        cleanup.push(stopWorker);

        await waitFor(
            async () =>
                (await f.call(f.client.token, `/v1/machines/${paired.machine.id}/daemon/v1/health`)).status === 200,
            'grant worker online'
        );

        // Two requests from Desktop 1 must produce the same opaque clientId; Desktop 2 and Browser produce distinct IDs.
        // None may leak raw token, credential ID, or browser session ID.
        const cred1Id = await f.store.db.read(tx => f.store.credentialId(tx, f.client.token));
        const res1 = await f.call(f.client.token, `/v1/machines/${paired.machine.id}/daemon/v1/health`);
        expect(res1.status).toBe(200);
        const finishedRequestId = lastRequestId!;

        const res2 = await f.call(desktop2, `/v1/machines/${paired.machine.id}/daemon/v1/health`);
        expect(res2.status).toBe(200);

        const res3 = await f.call(browserSession.apiToken, `/v1/machines/${paired.machine.id}/daemon/v1/health`);
        expect(res3.status).toBe(200);

        const auths = capturedActors.map(a => authenticatedWorkerAuthority(a)!);
        expect(auths.length).toBeGreaterThanOrEqual(4);
        const [aDesktop1Initial, aDesktop1Repeat, aDesktop2, aBrowser] = auths.slice(-4);
        for (const a of [aDesktop1Initial!, aDesktop1Repeat!, aDesktop2!, aBrowser!]) {
            expect(isOpaqueClientId(a.clientId)).toBe(true);
            expect(a.clientId).not.toContain(f.client.token);
            expect(a.clientId).not.toContain(cred1Id ?? 'none');
            expect(a.clientId).not.toContain(browserSession.id);
            expect(a.clientId).not.toContain('desktop:');
            expect(a.clientId).not.toContain('browser:');
        }
        expect(aDesktop1Initial!.clientId).toBe(aDesktop1Repeat!.clientId);
        expect(aDesktop2!.clientId).not.toBe(aDesktop1Repeat!.clientId);
        expect(aBrowser!.clientId).not.toBe(aDesktop1Repeat!.clientId);
        expect(aBrowser!.clientId).not.toBe(aDesktop2!.clientId);

        // HTTP request finished and no viewer is open; acquired grants remain valid and pass live backend verification.
        const grantDesktop1 = acquiredGrants[acquiredGrants.length - 3]!;
        const grantDesktop2 = acquiredGrants[acquiredGrants.length - 2]!;
        const grantBrowser = acquiredGrants[acquiredGrants.length - 1]!;
        expect(grantDesktop1.clientId).toBe(aDesktop1Repeat!.clientId!);
        expect(grantDesktop2.clientId).toBe(aDesktop2!.clientId!);
        expect(grantBrowser.clientId).toBe(aBrowser!.clientId!);
        expect(grantDesktop1.spaceId).toBe(f.space.id);
        expect(grantDesktop1.projectId).toBe('prj_1');
        expect(grantDesktop1.signal.aborted).toBe(false);
        await grantDesktop1.verify();
        await grantDesktop2.verify();
        await grantBrowser.verify();

        // Trying to acquire a new grant using a finished HTTP requestId fails closed (`not_found`).
        await expect(lastChannel!.acquire(finishedRequestId, f.space.id)).rejects.toThrow(/not_found/);

        // Explicit release aborts locally and removes server-side authority so verify fails closed.
        let lostCalled = 0;
        grantBrowser.subscribe(() => {
            lostCalled++;
        });
        grantBrowser.release();
        expect(grantBrowser.signal.aborted).toBe(true);
        expect(lostCalled).toBe(1);
        await expect(grantBrowser.verify()).rejects.toThrow();

        // Revoking Desktop 2's client trust pushes revocation to Desktop 2's grant with no HTTP request/viewer open,
        // while Desktop 1's grant remains completely valid!
        let desktop2Lost = false;
        grantDesktop2.subscribe(() => {
            desktop2Lost = true;
        });
        const desktop2CredId = await f.store.db.read(tx => f.store.credentialId(tx, desktop2));
        await f.store.db.write(tx => f.store.revokeClientTrust(tx, f.user.id, `desktop:${desktop2CredId!}`));
        // Trigger immediate sweep via a non-GET authenticated request or wait for 250ms periodic sweep.
        await waitFor(() => desktop2Lost && grantDesktop2.signal.aborted, 'Desktop 2 grant push-revoked', 2000);
        await expect(grantDesktop2.verify()).rejects.toThrow();
        await grantDesktop1.verify();

        // Same-ID re-enrollment (replacing membership token in WorkerStore) immediately aborts local grant.
        let desktop1Lost = false;
        grantDesktop1.subscribe(() => {
            desktop1Lost = true;
        });
        workerStore.saveMembership({ ...membership, token: 'wk_replaced_generation_token_123456' });
        await waitFor(() => desktop1Lost && grantDesktop1.signal.aborted, 'Desktop 1 grant aborted on re-enrollment');
        expect(() => grantDesktop1.assertCurrent()).toThrow();
    });

    test('revokes active grant on session revoke and Space loss with no live viewer, and rejects non-owner and cross-worker access', async () => {
        const f = await fixture();
        const workerDir = tempDir('eg-revoke-');
        const workerStore = new WorkerStore(workerDir);
        cleanup.push(() => workerStore.close());

        const pairCode = (await f.store.db.write(tx => f.machines.createPairing(tx, f.client.principal))).code;
        const paired = await f.store.db.write(tx =>
            f.machines.pair(tx, {
                code: pairCode,
                machineKey: crypto.randomUUID(),
                name: 'Grant Worker 2',
                platform: 'darwin',
                arch: process.arch,
            })
        );
        await f.store.db.write(tx =>
            f.machines.update(tx, f.client.principal, paired.machine.id, { controllerRequired: true }, false)
        );
        const membership: WorkerMembership = {
            backendId: f.backendId,
            url: f.url,
            machineId: paired.machine.id,
            token: paired.credential.token,
            ca: null,
            createdAt: Date.now(),
        };
        workerStore.saveMembership(membership);
        workerStore.assignProject('prj_s', f.backendId, f.space.id);

        // Create a non-owner team member who can access the machine's workspace in `f.space`.
        const member = await f.store.db.write(async tx => {
            const created = await f.store.createUser(tx, f.admin.principal, 'Member');
            await f.store.setMembership(tx, f.admin.principal, f.team.id, created.user.id, 'member');
            const trust = new BackendClientTrust(f.store);
            const pairing = await f.machines.createPairing(tx, created.credential.principal);
            const host = await f.machines.pair(tx, {
                code: pairing.code,
                machineKey: crypto.randomUUID(),
                name: 'Member Host',
                platform: 'linux',
                arch: process.arch,
            });
            const credId = await f.store.credentialId(tx, created.credential.token);
            const req = await trust.request(tx, created.user.id, credId, { name: 'Member Desktop' });
            const code = await trust.physicalCode(tx, host.credential.token, req.id);
            expect(await trust.confirm(tx, created.user.id, credId, req.id, code.code)).toBe(true);
            return { user: created.user, token: created.credential.token };
        });

        // Issue a 2nd approved owner token so we can revoke token A while checking the relay.
        const owner2 = await f.store.db.write(async tx => {
            const issued = await f.store.issue(tx, { backendId: f.backendId, kind: 'client', userId: f.user.id });
            const trust = new BackendClientTrust(f.store);
            const cred1Id = await f.store.credentialId(tx, f.client.token);
            const cred2Id = await f.store.credentialId(tx, issued.token);
            const req = await trust.request(tx, f.user.id, cred2Id, { name: 'Owner Desktop 2' });
            const code = await trust.code(tx, f.user.id, cred1Id, req.id);
            expect(await trust.confirm(tx, f.user.id, cred2Id, req.id, code.code)).toBe(true);
            return issued.token;
        });

        let memberAuthorityCount = 0;
        let memberRawAcquireError = '';
        let activeOwnerGrant: CloudExecutionGrant | undefined;

        const handler = createWorkerTunnelHandler({} as Services, workerStore, async (_req, actor) => {
            const auth = authenticatedWorkerAuthority(actor);
            if (!actor.owner) {
                if (auth) memberAuthorityCount++;
            } else if (auth?.acquireExecutionGrant) {
                activeOwnerGrant = await auth.acquireExecutionGrant('prj_s');
            }
            return Response.json({ ok: true });
        });

        const stopWorker = connectWorkspace(membership, async (route, init) => {
            if (init.actor && !init.actor.owner && init.requestId && init.executionGrants) {
                // Even if a buggy worker attempted a raw grant-acquire during a non-owner request, relay must refuse it.
                try {
                    await init.executionGrants.acquire(init.requestId, f.space.id);
                } catch (err) {
                    memberRawAcquireError = err instanceof Error ? err.message : String(err);
                }
            }
            return handler(route, init);
        });
        cleanup.push(stopWorker);

        await waitFor(
            async () => (await f.call(owner2, `/v1/machines/${paired.machine.id}/daemon/v1/health`)).status === 200,
            'worker 2 online'
        );

        // 1. Non-owner is refused by workspace authorization at the relay (404) and never receives worker authority.
        const memberRes = await f.call(member.token, `/v1/machines/${paired.machine.id}/daemon/v1/health`);
        expect(memberRes.status).toBe(404);
        expect(memberAuthorityCount).toBe(0);
        expect(memberRawAcquireError).toBe('');

        // Defense-in-depth on worker handler: even a direct non-owner TunnelActor never receives AuthenticatedWorkerAuthority.
        const directNonOwnerRes = await handler(
            { operation: 'health', transport: 'http', method: 'GET', target: '/v1/health' },
            {
                headers: {},
                signal: new AbortController().signal,
                membership,
                actor: { userId: member.user.id, owner: false, spaceIds: [f.space.id] },
                requestId: crypto.randomUUID(),
            }
        );
        expect(directNonOwnerRes.status).toBe(200);
        expect(memberAuthorityCount).toBe(0);

        // 2. Owner acquires grant via token 1; revoking token 1 via /v1/session/revoke pushes grant revocation immediately.
        const ownerRes = await f.call(f.client.token, `/v1/machines/${paired.machine.id}/daemon/v1/health`);
        expect(ownerRes.status).toBe(200);
        const grant1 = activeOwnerGrant!;
        expect(grant1.signal.aborted).toBe(false);
        await grant1.verify();

        expect((await f.call(f.client.token, '/v1/session/revoke', 'POST')).status).toBe(200);
        await waitFor(() => grant1.signal.aborted, 'grant revoked on session revoke', 2000);
        await expect(grant1.verify()).rejects.toThrow();

        // 3. Owner acquires grant via owner2; deleting the Space revokes the grant via push + verify fails closed.
        const ownerRes2 = await f.call(owner2, `/v1/machines/${paired.machine.id}/daemon/v1/health`);
        expect(ownerRes2.status).toBe(200);
        const grant2 = activeOwnerGrant!;
        await grant2.verify();

        expect((await f.call(owner2, `/v1/spaces/${f.space.id}`, 'DELETE')).status).toBe(200);
        await waitFor(() => grant2.signal.aborted, 'grant revoked on Space deletion', 2000);
        await expect(grant2.verify()).rejects.toThrow();
    });

    // Break: count the limits of an account per machine only, so many machines take the whole relay.
    test('one account shares its tunnel requests and execution grants over all its machines', async () => {
        const store = await BackendStore.openSqlite(tempDir('eg-user-limit-'));
        cleanup.push(() => store.close());
        const { admin, client, user, team } = (await store.db.write(tx => store.bootstrap(tx)))!;
        const machines = new BackendMachines(store);
        const tunnel = new BackendDaemonTunnel(store, machines);
        cleanup.push(() => tunnel.stop());
        const enroll = async (account: { principal: typeof client.principal; token: string }, userId: string) => {
            const space = await store.db.write(tx => store.createSpace(tx, account.principal, team.id, 'Main'));
            const hosts: RawPeerHarness[] = [];
            for (let i = 0; i < 9; i++) {
                const paired = await store.db.write(async tx =>
                    machines.pair(tx, {
                        code: (await machines.createPairing(tx, account.principal)).code,
                        machineKey: crypto.randomUUID(),
                        name: `Machine ${i}`,
                        platform: 'linux',
                        arch: 'x64',
                    })
                );
                await store.db.write(async tx => {
                    await machines.update(
                        tx,
                        account.principal,
                        paired.machine.id,
                        { controllerRequired: true },
                        false
                    );
                    if (i > 0) return;
                    const trust = new BackendClientTrust(store);
                    const credentialId = await store.credentialId(tx, account.token);
                    const request = await trust.request(tx, userId, credentialId, { name: 'Client' });
                    const code = await trust.physicalCode(tx, paired.credential.token, request.id);
                    expect(await trust.confirm(tx, userId, credentialId, request.id, code.code)).toBe(true);
                });
                const host = makeFakePeer(paired.machine.id, paired.credential.token);
                tunnel.open(host.peer);
                tunnel.message(
                    host.peer,
                    JSON.stringify({
                        type: 'ready',
                        backendId: store.backendId,
                        machineId: paired.machine.id,
                        operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
                        workspaceRevision: WORKSPACE_CONTRACT_REVISION,
                        executionGrantVersion: WORKSPACE_EXECUTION_GRANT_VERSION,
                    })
                );
                await waitFor(() => host.peer.data.ready, 'peer ready');
                hosts.push(host);
            }
            const ask = (host: RawPeerHarness) =>
                tunnel.request(
                    account.token,
                    host.peer.data.machineId,
                    new Request('http://127.0.0.1/v1/health'),
                    'health',
                    '',
                    () => undefined
                );
            const acquire = async (host: RawPeerHarness) => {
                const id = crypto.randomUUID();
                tunnel.message(
                    host.peer,
                    JSON.stringify({
                        type: 'grant-acquire',
                        id,
                        requestId: host.sent.find(message => message.type === 'request')!.id,
                        spaceId: space.id,
                        backendId: store.backendId,
                        machineId: host.peer.data.machineId,
                    })
                );
                await waitFor(() => host.sent.some(message => message.id === id), 'acquire result');
                return host.sent.find(message => message.id === id)!;
            };
            return { hosts, ask, acquire };
        };
        const first = await enroll(client, user.id);
        for (const host of first.hosts.slice(0, 8))
            for (let i = 0; i < 16; i++) void first.ask(host).catch(() => undefined);
        await waitFor(
            () => first.hosts.slice(0, 8).every(h => h.sent.filter(m => m.type === 'request').length === 16),
            'requests reached the machines'
        );
        await expect(first.ask(first.hosts[8]!)).rejects.toThrow('Too many tunnel requests');
        for (const host of first.hosts.slice(0, 4)) {
            const grants = await Promise.all(Array.from({ length: 16 }, () => first.acquire(host)));
            expect(grants.every(grant => grant.ok === true)).toBe(true);
        }
        expect(await first.acquire(first.hosts[4]!)).toMatchObject({ ok: false, reason: 'limit_exceeded' });

        // Another account keeps its own part.
        const other = await store.db.write(async tx => {
            const created = await store.createUser(tx, admin.principal, 'Other');
            await store.setMembership(tx, admin.principal, team.id, created.user.id, 'admin');
            return created;
        });
        const second = await enroll(
            { principal: other.credential.principal as typeof client.principal, token: other.credential.token },
            other.user.id
        );
        void second.ask(second.hosts[0]!).catch(() => undefined);
        await waitFor(() => second.hosts[0]!.sent.some(m => m.type === 'request'), 'request of the other account');
        expect(await second.acquire(second.hosts[0]!)).toMatchObject({ ok: true });
    });

    test('enforces peer replacement, cross-peer denial, TTL expiry, bounded quotas, and legacy mixed-version negotiation', async () => {
        const dir = tempDir('eg-direct-tunnel-');
        const store = await BackendStore.openSqlite(dir);
        cleanup.push(() => store.close());
        const { client, user, team } = (await store.db.write(tx => store.bootstrap(tx)))!;
        const space = await store.db.write(tx => store.createSpace(tx, client.principal, team.id, 'Main'));
        const otherSpace = await store.db.write(tx => store.createSpace(tx, client.principal, team.id, 'Other'));
        const machines = new BackendMachines(store);

        const pairOne = async (name: string) => {
            const code = (await store.db.write(tx => machines.createPairing(tx, client.principal))).code;
            const p = await store.db.write(tx =>
                machines.pair(tx, {
                    code,
                    machineKey: crypto.randomUUID(),
                    name,
                    platform: 'darwin',
                    arch: process.arch,
                })
            );
            await store.db.write(tx =>
                machines.update(tx, client.principal, p.machine.id, { controllerRequired: true }, false)
            );
            return p;
        };
        const m1 = await pairOne('Machine 1');
        const m2 = await pairOne('Machine 2');
        const mLegacy = await pairOne('Legacy Machine');

        // Approve client trust using m1's worker token.
        await store.db.write(async tx => {
            const trust = new BackendClientTrust(store);
            const credId = await store.credentialId(tx, client.token);
            const req = await trust.request(tx, user.id, credId, { name: 'Direct Test Desktop' });
            const code = await trust.physicalCode(tx, m1.credential.token, req.id);
            expect(await trust.confirm(tx, user.id, credId, req.id, code.code)).toBe(true);
        });

        let fakeNow = Date.now();
        const tunnel = new BackendDaemonTunnel(store, machines, {
            executionGrants: {
                minTtlMs: 50,
                maxTtlMs: 500,
                defaultTtlMs: 200,
                maxPerActor: 2,
                maxPerPeer: 2,
                maxTotal: 4,
                now: () => fakeNow,
            },
        });
        cleanup.push(() => tunnel.stop());

        const sendReady = async (h: RawPeerHarness, withGrants: boolean) => {
            tunnel.open(h.peer);
            expect(h.sent[0]).toMatchObject({
                type: 'bound',
                executionGrantVersion: WORKSPACE_EXECUTION_GRANT_VERSION,
            });
            tunnel.message(
                h.peer,
                JSON.stringify({
                    type: 'ready',
                    backendId: store.backendId,
                    machineId: h.peer.data.machineId,
                    operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
                    workspaceRevision: WORKSPACE_CONTRACT_REVISION,
                    ...(withGrants && { executionGrantVersion: WORKSPACE_EXECUTION_GRANT_VERSION }),
                })
            );
            await waitFor(() => h.peer.data.ready, 'peer ready');
        };

        const p1 = makeFakePeer(m1.machine.id, m1.credential.token);
        const p2 = makeFakePeer(m2.machine.id, m2.credential.token);
        const pLegacy = makeFakePeer(mLegacy.machine.id, mLegacy.credential.token);
        await sendReady(p1, true);
        await sendReady(p2, true);
        await sendReady(pLegacy, false);

        // Start a live HTTP request on p1 so we have a live requestId.
        const reqPromise1 = tunnel
            .request(
                client.token,
                m1.machine.id,
                new Request('http://127.0.0.1/v1/health'),
                'health',
                '',
                () => undefined
            )
            .catch(() => undefined);
        await waitFor(() => p1.sent.some(m => m.type === 'request'), 'request reached p1');
        const liveReq = p1.sent.find(m => m.type === 'request') as { id: string; actor: TunnelActor };
        expect(isOpaqueClientId(liveReq.actor.clientId)).toBe(true);

        // 1. Legacy peer: request omits `clientId` and unnegotiated `grant-acquire` is refused (`unsupported`).
        const legacyReqPromise = tunnel
            .request(
                client.token,
                mLegacy.machine.id,
                new Request('http://127.0.0.1/v1/health'),
                'health',
                '',
                () => undefined
            )
            .catch(() => undefined);
        await waitFor(() => pLegacy.sent.some(m => m.type === 'request'), 'request reached legacy peer');
        const legacyReq = pLegacy.sent.find(m => m.type === 'request') as {
            id: string;
            actor: Record<string, unknown>;
        };
        expect(legacyReq.actor.clientId).toBeUndefined();
        const legacyCallId = crypto.randomUUID();
        tunnel.message(
            pLegacy.peer,
            JSON.stringify({
                type: 'grant-acquire',
                id: legacyCallId,
                requestId: legacyReq.id,
                spaceId: space.id,
                backendId: store.backendId,
                machineId: mLegacy.machine.id,
            })
        );
        await waitFor(() => pLegacy.sent.some(m => m.id === legacyCallId), 'legacy acquire answered');
        expect(pLegacy.sent.find(m => m.id === legacyCallId)).toMatchObject({
            type: 'grant-acquire-result',
            ok: false,
            reason: 'unsupported',
        });

        // 2. Bounded quota (`maxPerActor = 2`): 1st and 2nd succeed, 3rd returns `limit_exceeded`.
        const acquireOn = async (h: RawPeerHarness, requestId: string, spaceId: string, ttlMs?: number) => {
            const callId = crypto.randomUUID();
            tunnel.message(
                h.peer,
                JSON.stringify({
                    type: 'grant-acquire',
                    id: callId,
                    requestId,
                    spaceId,
                    ...(ttlMs !== undefined && { ttlMs }),
                    backendId: store.backendId,
                    machineId: h.peer.data.machineId,
                })
            );
            await waitFor(() => h.sent.some(m => m.id === callId), 'acquire result');
            return h.sent.find(m => m.id === callId)!;
        };

        const g1 = await acquireOn(p1, liveReq.id, space.id, 150);
        const g2 = await acquireOn(p1, liveReq.id, space.id, 150);
        const g3 = await acquireOn(p1, liveReq.id, space.id, 150);
        expect(g1).toMatchObject({ ok: true, clientId: liveReq.actor.clientId });
        expect(g2).toMatchObject({ ok: true, clientId: liveReq.actor.clientId });
        expect(g3).toMatchObject({ ok: false, reason: 'limit_exceeded' });
        expect(tunnel.activeExecutionGrantCount()).toBe(2);

        // 2B. Defense-in-depth on relay manager: non-owner live request authority is refused with `forbidden`.
        const { BackendExecutionGrantManager } = await import('../src/backend/workspace/executionGrants');
        const nonOwnerSent: Record<string, unknown>[] = [];
        const nonOwnerMgr = new BackendExecutionGrantManager({
            store,
            isStopped: () => false,
            getPeer: id => (id === m1.machine.id ? p1.peer : undefined),
            send: (_peer, msg) => {
                nonOwnerSent.push(msg);
                return true;
            },
            awaitReturn: async () => undefined,
            opaqueClientId: () => 'cli_0123456789abcdef0123456789abcdef',
        });
        const nonOwnerCallId = crypto.randomUUID();
        await nonOwnerMgr.handleAcquire(
            p1.peer,
            nonOwnerCallId,
            { spaceId: space.id },
            {
                policy: machines,
                token: client.token,
                credentialId: null,
                userId: 'usr_non_owner',
                ownerUserId: user.id,
                owner: false,
                clientIdentity: 'desktop:fake',
                opaqueClientId: 'cli_0123456789abcdef0123456789abcdef',
                machineId: m1.machine.id,
                epochs: '[]',
                peer: p1.peer,
            }
        );
        expect(nonOwnerSent[0]).toMatchObject({
            type: 'grant-acquire-result',
            id: nonOwnerCallId,
            ok: false,
            reason: 'forbidden',
        });
        expect(nonOwnerMgr.activeCount()).toBe(0);

        // 3. Cross-peer denial: p2 cannot acquire using p1's requestId, cannot check p1's grantId, and cannot release p1's grantId.
        const crossAcquire = await acquireOn(p2, liveReq.id, space.id);
        expect(crossAcquire).toMatchObject({ ok: false, reason: 'not_found' });

        const checkOn = async (h: RawPeerHarness, grantId: string, spaceId: string) => {
            const callId = crypto.randomUUID();
            tunnel.message(
                h.peer,
                JSON.stringify({
                    type: 'grant-check',
                    id: callId,
                    grantId,
                    spaceId,
                    backendId: store.backendId,
                    machineId: h.peer.data.machineId,
                })
            );
            await waitFor(() => h.sent.some(m => m.id === callId), 'check result');
            return h.sent.find(m => m.id === callId)!;
        };

        expect(await checkOn(p2, g1.grantId as string, space.id)).toMatchObject({ ok: false, reason: 'forbidden' });
        // Wrong spaceId on the same peer is also refused (`forbidden`).
        expect(await checkOn(p1, g1.grantId as string, otherSpace.id)).toMatchObject({
            ok: false,
            reason: 'forbidden',
        });
        // Cross-peer release must NOT delete p1's grant.
        tunnel.message(
            p2.peer,
            JSON.stringify({
                type: 'grant-release',
                id: g1.grantId,
                backendId: store.backendId,
                machineId: m2.machine.id,
            })
        );
        await new Promise(r => setTimeout(r, 20));
        expect(await checkOn(p1, g1.grantId as string, space.id)).toMatchObject({ ok: true });

        // 4. TTL expiry: advancing clock past expiresAt causes sweep/check to expire and clean up grants.
        fakeNow += 200;
        expect(await checkOn(p1, g1.grantId as string, space.id)).toMatchObject({ ok: false, reason: 'expired' });
        await tunnel.sweep();
        expect(p1.sent.some(m => m.type === 'grant-revoke' && m.id === g2.grantId && m.reason === 'expired')).toBe(
            true
        );
        expect(tunnel.activeExecutionGrantCount()).toBe(0);

        // 5. Peer replacement: acquiring a fresh grant on p1 then opening replacement peer p1New for m1 clears p1's grant
        //    and refuses p1New checking the old grantId.
        const g4 = await acquireOn(p1, liveReq.id, space.id, 300);
        expect(g4).toMatchObject({ ok: true });
        expect(tunnel.activeExecutionGrantCount()).toBe(1);

        const p1New = makeFakePeer(m1.machine.id, m1.credential.token);
        await sendReady(p1New, true);
        expect(p1.closedCode).toBe(1001);
        expect(tunnel.activeExecutionGrantCount()).toBe(0);
        expect(await checkOn(p1New, g4.grantId as string, space.id)).toMatchObject({ ok: false, reason: 'not_found' });

        // Silence floating request promises cleanly on teardown.
        tunnel.stop();
        await Promise.allSettled([reqPromise1, legacyReqPromise]);
    });

    test('current worker stays backwards-compatible with a legacy relay omitting executionGrantVersion', async () => {
        const receivedReady: Record<string, unknown>[] = [];
        const server = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            fetch(req, srv) {
                if (srv.upgrade(req)) return;
                return new Response('ok');
            },
            websocket: {
                open(ws) {
                    // Legacy relay sends `bound` WITHOUT `executionGrantVersion`.
                    ws.send(
                        JSON.stringify({
                            type: 'bound',
                            backendId: 'b_legacy',
                            machineId: 'm_legacy',
                            operations: ['health'],
                        })
                    );
                },
                message(ws, raw) {
                    if (typeof raw !== 'string') return;
                    const msg = JSON.parse(raw) as Record<string, unknown>;
                    if (msg.type === 'ready') {
                        receivedReady.push(msg);
                        // Send a normal legacy `health` request (no `clientId` in actor).
                        ws.send(
                            JSON.stringify({
                                type: 'request',
                                id: crypto.randomUUID(),
                                backendId: 'b_legacy',
                                machineId: 'm_legacy',
                                operation: 'health',
                                method: 'GET',
                                target: '/v1/health',
                                transport: 'http',
                                headers: {},
                                body: false,
                                actor: { userId: 'u1', owner: true, spaceIds: ['s1'] },
                            })
                        );
                    }
                },
            },
        });
        cleanup.push(() => server.stop(true));

        const dir = tempDir('eg-legacy-relay-');
        const workerStore = new WorkerStore(dir);
        cleanup.push(() => workerStore.close());
        const membership: WorkerMembership = {
            backendId: 'b_legacy',
            url: `http://127.0.0.1:${server.port}`,
            machineId: 'm_legacy',
            token: 'wk_legacy_tok',
            ca: null,
            createdAt: Date.now(),
        };
        workerStore.saveMembership(membership);
        workerStore.assignProject('prj_l', 'b_legacy', 's1');

        let sawAuth: ReturnType<typeof authenticatedWorkerAuthority>;
        let directAcquireError = '';
        const handler = createWorkerTunnelHandler({} as Services, workerStore, async (_req, actor) => {
            sawAuth = authenticatedWorkerAuthority(actor);
            return Response.json({ ok: true });
        });
        const stop = connectWorkspace(membership, async (route, init) => {
            if (init.requestId && init.executionGrants) {
                expect(init.executionGrants.negotiated).toBe(false);
                try {
                    await init.executionGrants.acquire(init.requestId, 's1');
                } catch (err) {
                    directAcquireError = err instanceof Error ? err.message : String(err);
                }
            }
            return handler(route, init);
        });
        cleanup.push(stop);

        await waitFor(() => sawAuth !== undefined, 'legacy relay request handled');
        expect(receivedReady[0]?.executionGrantVersion).toBeUndefined();
        expect(sawAuth!.clientId).toBeUndefined();
        expect(sawAuth!.acquireExecutionGrant).toBeUndefined();
        expect(directAcquireError).toContain('not supported');
    });

    test('survives >10 browser-session token rotations, revokes on session logout, aborts on Space move, and acquires through workspace-command', async () => {
        const f = await fixture();
        const otherSpace = await f.store.db.write(tx => f.store.createSpace(tx, f.client.principal, f.team.id, 'Two'));
        const workerDir = tempDir('eg-rotations-');
        const workerStore = new WorkerStore(workerDir);
        cleanup.push(() => workerStore.close());

        const pairCode = (await f.store.db.write(tx => f.machines.createPairing(tx, f.client.principal))).code;
        const paired = await f.store.db.write(tx =>
            f.machines.pair(tx, {
                code: pairCode,
                machineKey: crypto.randomUUID(),
                name: 'Rotation Worker',
                platform: 'darwin',
                arch: process.arch,
            })
        );
        await f.store.db.write(tx =>
            f.machines.update(tx, f.client.principal, paired.machine.id, { controllerRequired: true }, false)
        );
        const membership: WorkerMembership = {
            backendId: f.backendId,
            url: f.url,
            machineId: paired.machine.id,
            token: paired.credential.token,
            ca: null,
            createdAt: Date.now(),
        };
        workerStore.saveMembership(membership);
        workerStore.assignProject('prj_rot', f.backendId, f.space.id);

        const authSvc = new BackendAuth(f.store);
        const webSession = await f.store.db.write(async tx => {
            const opened = await authSvc.openSession(tx, f.user.id, 'https://web.example.test');
            const trust = new BackendClientTrust(f.store);
            const cred1Id = await f.store.credentialId(tx, f.client.token);
            const bsCredId = await f.store.credentialId(tx, opened.apiToken);
            const req = await trust.request(tx, f.user.id, bsCredId, { name: 'Web Rotation Client' });
            const code = await trust.code(tx, f.user.id, cred1Id, req.id);
            expect(await trust.confirm(tx, f.user.id, bsCredId, req.id, code.code)).toBe(true);
            return opened;
        });

        let commandGrant: CloudExecutionGrant | undefined;
        const handler = createWorkerTunnelHandler({} as Services, workerStore, async (req, actor) => {
            const url = new URL(req.url);
            if (url.pathname === '/v1/commands') {
                const auth = authenticatedWorkerAuthority(actor);
                commandGrant = await auth?.acquireExecutionGrant?.('prj_rot');
                return Response.json({ ok: true });
            }
            return Response.json({ ok: true });
        });
        const stopWorker = connectWorkspace(membership, (route, init) => handler(route, init));
        cleanup.push(stopWorker);

        await waitFor(
            async () =>
                (await f.call(f.client.token, `/v1/machines/${paired.machine.id}/daemon/v1/health`)).status === 200,
            'rotation worker online'
        );

        // Acquire grant through a real `workspace-command` (`POST /v1/commands`) from the approved web session.
        const cmdRes = await f.call(
            webSession.apiToken,
            `/v1/machines/${paired.machine.id}/daemon/v1/commands`,
            'POST',
            {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    type: 'chat.rename',
                    requestId: 'req_cmd_1',
                    chatId: 'cht_1',
                    title: 'New Title',
                }),
            }
        );
        expect(cmdRes.status).toBe(200);
        expect(commandGrant).toBeDefined();
        const grant = commandGrant!;
        await grant.verify();

        // Rotate the browser session API token 12 times (> MAX_SESSION_API_TOKENS = 10) so the original token is pruned!
        for (let i = 0; i < 12; i++) {
            await f.store.db.write(tx => authSvc.issueSessionToken(tx, f.user.id, webSession.id, webSession.expiresAt));
        }
        // Original token is indeed pruned, yet the active grant survives sweeps and live `verify()` because the browser session is still valid!
        const origAuthCheck = await f.store.db.read(tx =>
            f.store.authenticate(tx, webSession.apiToken).then(
                () => true,
                () => false
            )
        );
        expect(origAuthCheck).toBe(false);
        await new Promise(r => setTimeout(r, 320));
        expect(grant.signal.aborted).toBe(false);
        await grant.verify();

        // Acquire a 2nd grant on the same rotated session (using latest issued token) and test Space move invalidation.
        const latestWebToken = await f.store.db.write(tx =>
            authSvc.issueSessionToken(tx, f.user.id, webSession.id, webSession.expiresAt)
        );
        const cmdRes2 = await f.call(latestWebToken, `/v1/machines/${paired.machine.id}/daemon/v1/commands`, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                type: 'chat.rename',
                requestId: 'req_cmd_2',
                chatId: 'cht_1',
                title: 'Moved Check',
            }),
        });
        expect(cmdRes2.status).toBe(200);
        const grant2 = commandGrant!;
        expect(grant2.clientId).toBe(grant.clientId);

        // Moving the project to another Space immediately aborts local grants bound to the old Space.
        workerStore.unlink('prj_rot');
        workerStore.assignProject('prj_rot', f.backendId, otherSpace.id);
        await waitFor(() => grant2.signal.aborted && grant.signal.aborted, 'grants aborted on Space relink');
        expect(() => grant2.assertCurrent()).toThrow();

        // Acquire a fresh grant on `otherSpace`, rotate >10 times so original token is pruned, then verify
        // client-trust revocation STILL revokes the rotated browser grant immediately via push!
        const cmdRes3 = await f.call(latestWebToken, `/v1/machines/${paired.machine.id}/daemon/v1/commands`, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                type: 'chat.rename',
                requestId: 'req_cmd_3',
                chatId: 'cht_1',
                title: 'Trust Revoke After Rotation',
            }),
        });
        expect(cmdRes3.status).toBe(200);
        const grant3 = commandGrant!;
        for (let i = 0; i < 12; i++) {
            await f.store.db.write(tx => authSvc.issueSessionToken(tx, f.user.id, webSession.id, webSession.expiresAt));
        }
        await grant3.verify();
        await f.store.db.write(tx => f.store.revokeClientTrust(tx, f.user.id, `browser:${webSession.id}`));
        await waitFor(() => grant3.signal.aborted, 'grant3 revoked on client trust revoke after token rotation', 2000);
        await expect(grant3.verify()).rejects.toThrow();

        // Re-approve client trust on a new browser session and verify browser-session logout revokes it immediately via push.
        const webSession2 = await f.store.db.write(async tx => {
            const opened = await authSvc.openSession(tx, f.user.id, 'https://web.example.test');
            const trust = new BackendClientTrust(f.store);
            const cred1Id = await f.store.credentialId(tx, f.client.token);
            const bsCredId = await f.store.credentialId(tx, opened.apiToken);
            const req = await trust.request(tx, f.user.id, bsCredId, { name: 'Web Logout Client' });
            const code = await trust.code(tx, f.user.id, cred1Id, req.id);
            expect(await trust.confirm(tx, f.user.id, bsCredId, req.id, code.code)).toBe(true);
            return opened;
        });
        const cmdRes4 = await f.call(
            webSession2.apiToken,
            `/v1/machines/${paired.machine.id}/daemon/v1/commands`,
            'POST',
            {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    type: 'chat.rename',
                    requestId: 'req_cmd_4',
                    chatId: 'cht_1',
                    title: 'Logout Check',
                }),
            }
        );
        expect(cmdRes4.status).toBe(200);
        const grant4 = commandGrant!;
        await grant4.verify();

        await f.store.db.write(tx => authSvc.revokeSessionTokens(tx, f.user.id, webSession2.id));
        await waitFor(() => grant4.signal.aborted, 'grant4 revoked on browser session logout', 2000);
        await expect(grant4.verify()).rejects.toThrow();
    });

    test('counts a confirmation from when it was asked for, and a pushed loss ends it at once', async () => {
        const { WorkerExecutionGrantClient } = await import('../src/backend/worker/executionGrants');
        const sent: Record<string, unknown>[] = [];
        const client = new WorkerExecutionGrantClient('b1', 'm1', true, payload => sent.push(payload) > 0, 5_000);
        const grantId = crypto.randomUUID();
        const clientId = 'cli_0123456789abcdef0123456789abcdef';
        const acquiring = client.acquire(crypto.randomUUID(), 'spc_1');
        const granted = { ok: true, clientId, ttlMs: 60_000 };
        client.handleMessage({ type: 'grant-acquire-result', id: sent[0]!.id, grantId, ...granted });
        const lease = await acquiring;
        const checks = () => sent.filter(m => m.type === 'grant-check');
        const confirm = () => client.handleMessage({ type: 'grant-check-result', id: checks().at(-1)!.id, ...granted });

        // The answer to the first check is slow. Callers that come a second later do not take it for theirs: one
        // check follows it for all of them.
        const first = lease.verify();
        await Bun.sleep(1_050);
        let settled = 0;
        const late = [lease.verify(), lease.verify()].map(check => check.then(() => settled++));
        expect(checks()).toHaveLength(1);
        confirm();
        await first;
        await waitFor(() => checks().length === 2, 'one check that follows');
        expect(settled).toBe(0);
        confirm();
        await Promise.all(late);
        expect(checks()).toHaveLength(2);

        // A late answer with nobody waiting behind it is no answer for the next caller either.
        await Bun.sleep(1_050);
        const slow = lease.verify();
        await Bun.sleep(1_050);
        confirm();
        await slow;
        const next = lease.verify();
        expect(checks()).toHaveLength(4);
        confirm();
        await next;

        // Confirmed just now, and lost all the same.
        await lease.verify();
        expect(checks()).toHaveLength(4);
        client.handleMessage({ type: 'grant-revoke', id: grantId, reason: 'revoked' });
        expect(lease.signal.aborted).toBe(true);
        await expect(lease.verify()).rejects.toThrow(/no longer active/);
        client.closeAll();
    });

    test('handles clock skew via relative TTL, coalesces concurrent verify calls, preserves grant on transient timeout, releases orphan acquires, and aborts on WS close', async () => {
        const { WorkerExecutionGrantClient } = await import('../src/backend/worker/executionGrants');
        const sent: Record<string, unknown>[] = [];
        const client = new WorkerExecutionGrantClient(
            'b1',
            'm1',
            true,
            payload => {
                sent.push(payload);
                return true;
            },
            80
        );

        // 1. Clock skew: relay wall clock is 1 hour in the past (`expiresAt = Date.now() - 3_600_000`),
        //    yet relative `ttlMs = 60_000` succeeds and computes local deadline from worker's clock!
        const reqId = crypto.randomUUID();
        const acquiring = client.acquire(reqId, 'spc_1');
        expect(sent).toHaveLength(1);
        const acquireCallId = sent[0]!.id as string;
        const grantId = crypto.randomUUID();
        const clientId = 'cli_0123456789abcdef0123456789abcdef';
        client.handleMessage({
            type: 'grant-acquire-result',
            id: acquireCallId,
            ok: true,
            grantId,
            clientId,
            ttlMs: 60_000,
            expiresAt: Date.now() - 3_600_000,
        });
        const lease = await acquiring;
        expect(lease.signal.aborted).toBe(false);
        expect(lease.expiresAt).toBeGreaterThan(Date.now() + 30_000);

        // 2. One confirmation answers for a second, so that the layers of one browser action share a round trip:
        //    callers join the check on the wire, a later one is answered by it, and after that second it asks again.
        const checks = () => sent.filter(m => m.type === 'grant-check');
        const confirm = (index: number) =>
            client.handleMessage({
                type: 'grant-check-result',
                id: checks().at(index)!.id,
                ok: true,
                clientId,
                ttlMs: 55_000,
                expiresAt: Date.now() - 3_600_000,
            });
        const verifies = [lease.verify(), lease.verify(), lease.verify()];
        expect(checks()).toHaveLength(1);
        confirm(0);
        await Promise.all(verifies);
        await lease.verify();
        expect(checks()).toHaveLength(1);
        await Bun.sleep(1_050);

        // 3. Transient RPC timeout on verify() rejects ONLY that call without destroying the grant!
        await expect(lease.verify()).rejects.toThrow(/timed out/);
        expect(lease.signal.aborted).toBe(false);
        const nextVerify = lease.verify();
        const latestCheck = checks().at(-1)!;
        client.handleMessage({
            type: 'grant-check-result',
            id: latestCheck.id,
            ok: true,
            clientId,
            ttlMs: 50_000,
        });
        await nextVerify;

        // 4. Cancelled acquire whose late success arrives from relay immediately emits `grant-release` so no orphan leaks.
        const cancelCtrl = new AbortController();
        const orphanAcquire = client.acquire(crypto.randomUUID(), 'spc_1', { signal: cancelCtrl.signal });
        const orphanCallId = sent.filter(m => m.type === 'grant-acquire').at(-1)!.id as string;
        cancelCtrl.abort();
        await expect(orphanAcquire).rejects.toThrow(/aborted/);
        const lateGrantId = crypto.randomUUID();
        client.handleMessage({
            type: 'grant-acquire-result',
            id: orphanCallId,
            ok: true,
            grantId: lateGrantId,
            clientId,
            ttlMs: 60_000,
        });
        expect(sent.some(m => m.type === 'grant-release' && m.id === lateGrantId)).toBe(true);

        await Bun.sleep(1_050);
        // 5. Socket close aborts live lease and rejects in-flight verify immediately.
        const pendingVerify = lease.verify();
        client.closeAll();
        expect(lease.signal.aborted).toBe(true);
        await expect(pendingVerify).rejects.toThrow(/closed/);

        // 6. Relay rechecks `isRequestLive()` after validation so a request cancelled mid-acquire mints zero grants.
        const { BackendExecutionGrantManager } = await import('../src/backend/workspace/executionGrants');
        const dir = tempDir('eg-cancel-mid-');
        const store = await BackendStore.openSqlite(dir);
        cleanup.push(() => store.close());
        const { client: c, user, team } = (await store.db.write(tx => store.bootstrap(tx)))!;
        const sp = await store.db.write(tx => store.createSpace(tx, c.principal, team.id, 'S'));
        const machines = new BackendMachines(store);
        const pairCode = (await store.db.write(tx => machines.createPairing(tx, c.principal))).code;
        const p = await store.db.write(tx =>
            machines.pair(tx, {
                code: pairCode,
                machineKey: crypto.randomUUID(),
                name: 'M',
                platform: 'darwin',
                arch: process.arch,
            })
        );
        await store.db.write(tx => machines.update(tx, c.principal, p.machine.id, { controllerRequired: true }, false));
        await store.db.write(async tx => {
            const trust = new BackendClientTrust(store);
            const credId = await store.credentialId(tx, c.token);
            const req = await trust.request(tx, user.id, credId, { name: 'D' });
            const code = await trust.physicalCode(tx, p.credential.token, req.id);
            expect(await trust.confirm(tx, user.id, credId, req.id, code.code)).toBe(true);
        });
        const fakePeer = makeFakePeer(p.machine.id, p.credential.token);
        fakePeer.peer.data.ready = true;
        fakePeer.peer.data.executionGrantVersion = WORKSPACE_EXECUTION_GRANT_VERSION;
        const { authorizeTunnelWorkspace } = await import('../src/backend/workspace/authorization');
        const auth = await authorizeTunnelWorkspace(store, machines, c.token, p.machine.id);
        const mgr = new BackendExecutionGrantManager({
            store,
            isStopped: () => false,
            getPeer: id => (id === p.machine.id ? fakePeer.peer : undefined),
            send: (peer, msg) => peer.send(JSON.stringify(msg)) !== 0,
            awaitReturn: async () => undefined,
            opaqueClientId: () => clientId,
        });
        const callId = crypto.randomUUID();
        await mgr.handleAcquire(
            fakePeer.peer,
            callId,
            { spaceId: sp.id },
            {
                policy: machines,
                token: c.token,
                credentialId: auth.credentialId,
                userId: auth.access.userId,
                ownerUserId: auth.access.ownerUserId,
                owner: true,
                clientIdentity: auth.clientIdentity,
                opaqueClientId: clientId,
                machineId: p.machine.id,
                epochs: auth.epochs,
                peer: fakePeer.peer,
            },
            () => false
        );
        expect(fakePeer.sent[0]).toMatchObject({
            type: 'grant-acquire-result',
            id: callId,
            ok: false,
            reason: 'not_found',
        });
        expect(mgr.activeCount()).toBe(0);

        // 7. Rejecting db.read during sweep() MUST NOT crash with an unhandled rejection, and fails closed by revoking active grants.
        const okCallId = crypto.randomUUID();
        await mgr.handleAcquire(
            fakePeer.peer,
            okCallId,
            { spaceId: sp.id },
            {
                policy: machines,
                token: c.token,
                credentialId: auth.credentialId,
                userId: auth.access.userId,
                ownerUserId: auth.access.ownerUserId,
                owner: true,
                clientIdentity: auth.clientIdentity,
                opaqueClientId: clientId,
                machineId: p.machine.id,
                epochs: auth.epochs,
                peer: fakePeer.peer,
            },
            () => true
        );
        const okReply = fakePeer.sent.find(m => m.id === okCallId)!;
        expect(okReply).toMatchObject({ ok: true });
        expect(mgr.activeCount()).toBe(1);

        const origRead = store.db.read.bind(store.db);
        (store.db as { read: typeof store.db.read }).read = () => Promise.reject(new Error('simulated db outage'));
        try {
            await mgr.sweep(Date.now());
        } finally {
            (store.db as { read: typeof store.db.read }).read = origRead;
        }
        expect(mgr.activeCount()).toBe(0);
        expect(
            fakePeer.sent.some(m => m.type === 'grant-revoke' && m.id === okReply.grantId && m.reason === 'revoked')
        ).toBe(true);
    });

    test('gates hosted-browser-target behind hostedBrowserTargets=true and negotiated executionGrantVersion>=1', async () => {
        const runScenario = async (offerGrants: boolean, hostedBrowserTargets: boolean | undefined) => {
            let readyOps: string[] = [];
            let closedCode: number | undefined;
            let admitted = false;
            const server = Bun.serve({
                port: 0,
                hostname: '127.0.0.1',
                fetch(req, srv) {
                    if (srv.upgrade(req)) return;
                    return new Response('ok');
                },
                websocket: {
                    open(ws) {
                        ws.send(
                            JSON.stringify({
                                type: 'bound',
                                backendId: 'b_gate',
                                machineId: 'm_gate',
                                operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
                                ...(offerGrants && { executionGrantVersion: WORKSPACE_EXECUTION_GRANT_VERSION }),
                            })
                        );
                    },
                    message(ws, raw) {
                        if (typeof raw !== 'string') return;
                        const msg = JSON.parse(raw) as Record<string, unknown>;
                        if (msg.type === 'ready') {
                            readyOps = msg.operations as string[];
                            // Attempt to send a `hosted-browser-target` request; worker must reject with 4002 unless advertised.
                            const reqId = crypto.randomUUID();
                            ws.send(
                                JSON.stringify({
                                    type: 'request',
                                    id: reqId,
                                    backendId: 'b_gate',
                                    machineId: 'm_gate',
                                    operation: 'hosted-browser-target',
                                    method: 'POST',
                                    target: '/v1/projects/prj_1/browser-target',
                                    transport: 'http',
                                    headers: { 'content-type': 'application/json' },
                                    body: true,
                                    actor: {
                                        userId: 'u1',
                                        owner: true,
                                        spaceIds: ['s1'],
                                        ...(offerGrants && { clientId: 'cli_0123456789abcdef0123456789abcdef' }),
                                    },
                                })
                            );
                            const payload = new TextEncoder().encode(
                                JSON.stringify({
                                    action: 'resolve-run',
                                    runId: 'run_1',
                                    tabId: 'tab_1',
                                    place: { folderId: 'fld_1' },
                                })
                            );
                            const chunk = new Uint8Array(36 + payload.length);
                            chunk.set(new TextEncoder().encode(reqId), 0);
                            chunk.set(payload, 36);
                            ws.send(chunk);
                            ws.send(
                                JSON.stringify({
                                    type: 'end',
                                    id: reqId,
                                    backendId: 'b_gate',
                                    machineId: 'm_gate',
                                })
                            );
                        }
                    },
                    close(_ws, code) {
                        closedCode = code;
                    },
                },
            });
            cleanup.push(() => server.stop(true));

            const membership: WorkerMembership = {
                backendId: 'b_gate',
                url: `http://127.0.0.1:${server.port}`,
                machineId: 'm_gate',
                token: 'wk_gate_tok',
                ca: null,
                createdAt: Date.now(),
            };
            const stop = connectWorkspace(
                membership,
                async route => {
                    if (route.operation === 'hosted-browser-target') admitted = true;
                    return Response.json({ ok: true });
                },
                undefined,
                hostedBrowserTargets === undefined ? undefined : { hostedBrowserTargets }
            );
            cleanup.push(stop);

            await waitFor(() => readyOps.length > 0 && (admitted || closedCode !== undefined), 'gate scenario settled');
            stop();
            return { readyOps, admitted, closedCode };
        };

        // 1. Default (hostedBrowserTargets omitted) + executionGrantVersion 1 -> NOT advertised, request refused (4002).
        const def = await runScenario(true, undefined);
        expect(def.readyOps).not.toContain('hosted-browser-target');
        expect(def.admitted).toBe(false);
        expect(def.closedCode).toBe(4002);

        // 2. hostedBrowserTargets=true + legacy relay (no executionGrantVersion) -> NOT advertised, request refused (4002).
        const legacy = await runScenario(false, true);
        expect(legacy.readyOps).not.toContain('hosted-browser-target');
        expect(legacy.admitted).toBe(false);
        expect(legacy.closedCode).toBe(4002);

        // 3. hostedBrowserTargets=true + negotiated executionGrantVersion 1 -> advertised AND admitted!
        const enabled = await runScenario(true, true);
        expect(enabled.readyOps).toContain('hosted-browser-target');
        expect(enabled.admitted).toBe(true);

        // 4. BackendWorker carries hostedBrowserTargets (default false, opt-in true).
        const { BackendWorker } = await import('../src/backend/worker/worker');
        const dir = tempDir('eg-worker-opt-');
        const ws = new WorkerStore(dir);
        cleanup.push(() => ws.close());
        expect(new BackendWorker(ws).options.hostedBrowserTargets).toBe(false);
        expect(new BackendWorker(ws, { hostedBrowserTargets: true }).options.hostedBrowserTargets).toBe(true);
    });
});
