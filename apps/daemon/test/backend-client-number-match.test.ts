import { afterAll, afterEach, expect, test } from 'bun:test';

import { BackendAuth } from '../src/backend/auth';
import { closeFixtures, confirmFixtureClient, fixture } from './backend-workspace-fixture';
import { cleanTempDirs } from './helpers';

import type { BackendClientTrustRequest, BackendClientTrustStatus } from '@clowdy/protocol';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

async function setup() {
    const f = await fixture();
    const auth = new BackendAuth(f.store);
    const session = await f.store.db.write(tx => auth.openSession(tx, f.user.id, 'https://example.test'));
    const post = (token: string, action: string, body: unknown) =>
        f.call(token, `/v1/client-trust/${action}`, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    const requestNumber = async () =>
        (await post(session.apiToken, 'request', { name: 'Browser', numberMatch: true })).json() as Promise<
            BackendClientTrustRequest & { numberMatch: { number: string } }
        >;
    const status = async (token: string) =>
        (await f.call(token, '/v1/client-trust')).json() as Promise<BackendClientTrustStatus>;
    return { ...f, post, status, requestNumber, browser: session.apiToken };
}

test('only the requesting browser sees its stable number; a trusted client approves that exact request', async () => {
    const f = await setup();
    const request = await f.requestNumber();
    expect(request.numberMatch.number).toMatch(/^\d{3}$/);
    expect(await f.requestNumber()).toEqual(request);
    expect((await f.status(f.browser)).requests).toEqual([request]);
    expect((await f.status(f.client.token)).requests).toEqual([{ ...request, numberMatch: {} }]);

    const approval = { requestId: request.id, number: request.numberMatch.number };
    expect((await f.post(f.browser, 'approve', approval)).status).toBe(403);
    expect((await f.post(f.browser, 'confirm', { requestId: request.id, code: approval.number })).status).toBe(400);
    expect((await f.remote(f.browser, 'health')).status).toBe(403);

    const result = await f.post(f.client.token, 'approve', approval);
    expect({ status: result.status, body: await result.json() }).toEqual({ status: 200, body: { ok: true } });
    expect(await f.status(f.browser)).toMatchObject({ trusted: true, requests: [] });
    expect((await f.remote(f.browser, 'health')).status).toBe(200);
    expect((await f.post(f.client.token, 'approve', approval)).status).toBe(409);
});

test('a trusted client from another account cannot approve a request even with its number', async () => {
    const f = await setup();
    const request = await f.requestNumber();
    const other = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Another account'));
    await confirmFixtureClient(f, other.credential.token);

    const result = await f.post(other.credential.token, 'approve', {
        requestId: request.id,
        number: request.numberMatch.number,
    });
    expect({ status: result.status, body: await result.json() }).toMatchObject({
        status: 409,
        body: { error: 'conflict' },
    });
    expect((await f.status(f.browser)).trusted).toBe(false);
});

test('concurrent wrong attempts exhaust the request without consuming the transferable code fallback', async () => {
    const f = await setup();
    const request = await f.requestNumber();
    const wrong = ['000', '001'].find(number => number !== request.numberMatch.number)!;
    const approve = (number: string) => f.post(f.client.token, 'approve', { requestId: request.id, number });
    const incorrect = await Promise.all(Array.from({ length: 5 }, () => approve(wrong)));
    expect(incorrect.map(response => response.status)).toEqual([400, 400, 400, 400, 400]);
    expect((await approve(request.numberMatch.number)).status).toBe(429);
    expect((await f.post(f.client.token, 'code', { requestId: request.id })).status).toBe(409);

    const fallback = (await (
        await f.post(f.browser, 'request', { numberMatch: false })
    ).json()) as BackendClientTrustRequest;
    expect(fallback).not.toHaveProperty('numberMatch');
    expect(fallback.id).not.toBe(request.id);
    expect((await approve(request.numberMatch.number)).status).toBe(409);
    const result = (await (await f.post(f.client.token, 'code', { requestId: fallback.id })).json()) as {
        code: string;
    };
    expect(result.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect((await f.post(f.browser, 'confirm', { requestId: fallback.id, code: result.code })).status).toBe(200);
});
