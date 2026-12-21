import { afterAll, afterEach, expect, setSystemTime, test } from 'bun:test';
import { INTERACTIVE_SUBPROTOCOL, INTERACTIVE_VERSION } from '@clowdy/protocol';

import { closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, waitFor } from './helpers';

import type { BackendControllerPairing, BackendMachineView } from '@clowdy/protocol';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

async function openInteractive(url: string, machineId: string, token: string) {
    const frames: Record<string, unknown>[] = [];
    const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/v1/machines/${machineId}/daemon/v1/interactive`, {
        protocols: [INTERACTIVE_SUBPROTOCOL],
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-backend-protocol': '1',
        },
    } as never);
    let closed: { code: number; reason: string } | undefined;
    socket.onmessage = event => {
        if (typeof event.data === 'string') frames.push(JSON.parse(event.data));
    };
    socket.onclose = event => {
        closed = { code: event.code, reason: event.reason };
    };
    await waitFor(() => socket.readyState === WebSocket.OPEN || closed !== undefined, 'interactive socket open');
    expect(socket.readyState).toBe(WebSocket.OPEN);
    await waitFor(() => frames.some(frame => frame.type === 'ready'), 'interactive ready');
    return { socket, frames, isClosed: () => closed !== undefined };
}

test('requires controller code for same-account and cross-account devices, lists controllers, and revokes live tunnels', async () => {
    const f = await fixture();
    const sameUserSecondDevice = await f.store.db.write(tx =>
        f.store.issue(tx, {
            backendId: f.backendId,
            kind: 'client',
            userId: f.user.id,
        })
    );
    const otherUser = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));

    // Enabling controller pairing requires explicit code approval even for another device on the same account.
    const pairingRes = await f.call(f.client.token, `/v1/machines/${f.machine.id}/controller-pairings`, 'POST', {
        headers: { 'content-type': 'application/json' },
        body: '{}',
    });
    expect(pairingRes.status).toBe(200);
    const firstPairing = (await pairingRes.json()) as BackendControllerPairing;
    expect(firstPairing.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    // Same-account unapproved device cannot tunnel and sees workspace.access === 'none'.
    expect((await f.remote(sameUserSecondDevice.token, 'health')).status).toBe(403);
    const sameListBefore = (await (
        await f.call(sameUserSecondDevice.token, '/v1/machines')
    ).json()) as BackendMachineView[];
    expect(sameListBefore.find(m => m.id === f.machine.id)?.workspace?.access).toBe('none');

    // Cross-account unapproved user cannot see or reach the machine.
    expect((await f.remote(otherUser.credential.token, 'health')).status).toBe(404);
    const otherListBefore = (await (
        await f.call(otherUser.credential.token, '/v1/machines')
    ).json()) as BackendMachineView[];
    expect(otherListBefore).toEqual([]);

    // Refreshing replaces the unredeemed code so the first one no longer works.
    const refreshedRes = await f.call(f.client.token, `/v1/machines/${f.machine.id}/controller-pairings`, 'POST', {
        headers: { 'content-type': 'application/json' },
        body: '{}',
    });
    const refreshed = (await refreshedRes.json()) as BackendControllerPairing;
    const staleRedeem = await f.call(sameUserSecondDevice.token, '/v1/controller-pairings/redeem', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: firstPairing.code, name: 'Travel MacBook', platform: 'darwin' }),
    });
    expect(staleRedeem.status).toBe(400);

    // Same-account second device redeems the refreshed code (tolerating lowercase and no dash).
    const redeemSame = await f.call(sameUserSecondDevice.token, '/v1/controller-pairings/redeem', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            code: refreshed.code.toLowerCase().replace('-', ''),
            name: 'Travel MacBook',
            platform: 'darwin',
        }),
    });
    expect(redeemSame.status).toBe(200);
    expect(((await redeemSame.json()) as { machine: BackendMachineView }).machine.workspace?.access).toBe('owner');
    expect((await f.remote(sameUserSecondDevice.token, 'health')).status).toBe(200);

    // Code is single-use.
    const reuse = await f.call(otherUser.credential.token, '/v1/controller-pairings/redeem', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: refreshed.code, name: 'Bob Laptop', platform: 'linux' }),
    });
    expect(reuse.status).toBe(400);

    // Cross-account user redeems a new code and opens a live interactive WebSocket tunnel.
    const code2 = (
        (await (
            await f.call(f.client.token, `/v1/machines/${f.machine.id}/controller-pairings`, 'POST', {
                headers: { 'content-type': 'application/json' },
                body: '{}',
            })
        ).json()) as BackendControllerPairing
    ).code;
    const redeemOther = await f.call(otherUser.credential.token, '/v1/controller-pairings/redeem', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: code2, name: 'Bob Laptop', platform: 'linux' }),
    });
    expect(redeemOther.status).toBe(200);
    expect((await f.remote(otherUser.credential.token, 'health')).status).toBe(200);

    const bobWs = await openInteractive(f.url, f.machine.id, otherUser.credential.token);
    bobWs.socket.send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'subscribe', id: 'sub-bob', cursor: 0 }));

    // Owner sees both approved controller devices in GET /v1/machines.
    const ownerMachines = (await (await f.call(f.client.token, '/v1/machines')).json()) as BackendMachineView[];
    const ownView = ownerMachines.find(m => m.id === f.machine.id)!;
    expect(ownView.controllerRequired).toBe(true);
    expect(ownView.controllers?.map(c => ({ name: c.name, platform: c.platform, userName: c.userName }))).toEqual([
        { name: 'Bob Laptop', platform: 'linux', userName: 'Bob' },
        { name: 'Travel MacBook', platform: 'darwin', userName: 'Local user' },
    ]);

    // Revoking Bob's controller entry closes Bob's live tunnel and removes access.
    const bobController = ownView.controllers!.find(c => c.name === 'Bob Laptop')!;
    const revokeRes = await f.call(
        f.client.token,
        `/v1/machines/${f.machine.id}/controllers/${bobController.id}`,
        'DELETE'
    );
    expect(revokeRes.status).toBe(200);
    await waitFor(() => bobWs.isClosed(), 'revoked controller interactive socket closed');
    expect((await f.remote(otherUser.credential.token, 'health')).status).toBe(404);
    expect((await f.remote(sameUserSecondDevice.token, 'health')).status).toBe(200);

    // Disabling controllerRequired revokes remaining controller entries and restores normal owner access.
    const disableRes = await f.call(f.client.token, `/v1/machines/${f.machine.id}`, 'PATCH', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ controllerRequired: false }),
    });
    expect(disableRes.status).toBe(200);
    const updated = (await disableRes.json()) as BackendMachineView;
    expect(updated.controllerRequired).toBe(false);
    expect(updated.controllers).toEqual([]);
});

test('rejects an expired controller pairing code as invalid input', async () => {
    const f = await fixture();
    const now = Date.now();
    setSystemTime(now);
    const pairingRes = await f.call(f.client.token, `/v1/machines/${f.machine.id}/controller-pairings`, 'POST', {
        headers: { 'content-type': 'application/json' },
        body: '{}',
    });
    const { code } = (await pairingRes.json()) as BackendControllerPairing;

    setSystemTime(now + 11 * 60_000);
    const otherUser = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));
    const redeem = await f.call(otherUser.credential.token, '/v1/controller-pairings/redeem', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, name: 'Bob Laptop', platform: 'linux' }),
    });
    expect({ status: redeem.status, body: await redeem.json() }).toMatchObject({
        status: 400,
        body: { error: 'invalid' },
    });
});
