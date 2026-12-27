import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { INTERACTIVE_SUBPROTOCOL, ROUTES, terminalTokenProtocol } from '@clowdy/protocol';

import { MAX_INTERACTIVE_SOCKETS } from '../src/http/interactive-socket';
import { openFolder } from './fs-helpers';
import { cleanTempDirs, command, startHarness, waitFor } from './helpers';

import type { Harness } from './helpers';

let h: Harness;
const sockets: WebSocket[] = [];

beforeEach(async () => {
    h = await startHarness();
});
afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await h.stop();
});
afterAll(cleanTempDirs);

interface Client {
    socket: WebSocket;
    frames: any[];
    opened: Promise<boolean>;
    closed: Promise<number>;
    send(frame: Record<string, unknown>): void;
    /** The answer to the request with this id. */
    answer(id: string): Promise<any>;
}

function connect(options: { token?: string; origin?: string; protocols?: string[]; query?: string } = {}): Client {
    const token = options.token ?? h.config.token;
    const socket = new WebSocket(`${h.url.replace('http:', 'ws:')}/v1/interactive${options.query ?? ''}`, {
        protocols: options.protocols ?? [INTERACTIVE_SUBPROTOCOL, terminalTokenProtocol(token)],
        headers: { origin: options.origin ?? 'app://clowdy' },
    } as never);
    sockets.push(socket);
    const frames: any[] = [];
    socket.onmessage = event => frames.push(JSON.parse(String(event.data)));
    return {
        socket,
        frames,
        opened: new Promise(resolve => {
            socket.onopen = () => resolve(true);
            socket.onerror = () => resolve(false);
        }),
        closed: new Promise(resolve => socket.addEventListener('close', event => resolve(event.code))),
        send: frame => socket.send(JSON.stringify({ v: 1, ...frame })),
        answer: id =>
            waitFor(
                () => frames.find(frame => (frame.type === 'response' || frame.type === 'error') && frame.id === id),
                `the answer to ${id}`
            ),
    };
}

async function ready(): Promise<Client> {
    const client = connect();
    expect(await client.opened).toBe(true);
    await waitFor(() => client.frames.find(frame => frame.type === 'ready'), 'ready');
    return client;
}

test('opens with the daemon protocol and the session limits', async () => {
    const client = await ready();
    expect(client.frames[0]).toMatchObject({ v: 1, type: 'ready', protocol: 2, limits: { maxPending: 64 } });
});

test.each([
    ['a wrong bearer', { token: 'wrong' }],
    ['an untrusted origin', { origin: 'https://evil.example' }],
    ['no interactive subprotocol', { protocols: [terminalTokenProtocol('test-token')] }],
    ['another protocol major', { query: '?protocol=1' }],
])('refuses to open with %s', async (_name, options) => {
    expect(await connect(options).opened).toBe(false);
});

test('refuses the upgrade over HTTP with the status of each reason', async () => {
    const statuses = [
        (await fetch(`${h.url}/v1/interactive`)).status,
        (await fetch(`${h.url}/v1/interactive`, { headers: { authorization: 'Bearer wrong' } })).status,
        (await h.fetch('/v1/interactive', { headers: { origin: 'https://evil.example' } })).status,
        (await h.fetch('/v1/interactive')).status,
    ];
    expect(statuses).toEqual([401, 401, 403, 400]);
});

test('answers a read with what the same request over HTTP answers', async () => {
    const client = await ready();
    client.send({
        type: 'request',
        id: 'missing',
        lane: 'interactive',
        method: 'GET',
        path: '/v1/chats/cht_none/items',
    });
    client.send({ type: 'request', id: 'agents', lane: 'background', method: 'GET', path: '/v1/agents' });
    const [missing, agents] = await Promise.all([client.answer('missing'), client.answer('agents')]);
    const httpMissing = await h.fetch('/v1/chats/cht_none/items');
    const httpAgents = await h.fetch('/v1/agents');
    expect([missing.status, missing.body, agents.status, agents.body]).toEqual([
        httpMissing.status,
        await httpMissing.json(),
        httpAgents.status,
        await httpAgents.json(),
    ]);
});

test('runs a command once per request id, as over HTTP', async () => {
    const client = await ready();
    const projects = () => (h.store.db.query('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n;
    const before = projects();
    const add = command('project.add', { name: 'Socket' });
    client.send({ type: 'request', id: 'first', lane: 'control', method: 'POST', path: '/v1/commands', body: add });
    const first = await client.answer('first');
    client.send({ type: 'request', id: 'again', lane: 'control', method: 'POST', path: '/v1/commands', body: add });
    const again = await client.answer('again');
    expect([first.status, again.body, projects() - before]).toEqual([200, first.body, 1]);
});

test('saves the auto-sync choice and reads it back over the interactive socket', async () => {
    const client = await ready();
    const path = ROUTES.gitAutoSync;
    client.send({
        type: 'request',
        id: 'disable',
        lane: 'interactive',
        method: 'POST',
        path,
        body: { enabled: false },
    });
    expect(await client.answer('disable')).toMatchObject({ type: 'response', status: 200, body: { enabled: false } });

    client.send({ type: 'request', id: 'read', lane: 'interactive', method: 'GET', path });
    expect(await client.answer('read')).toMatchObject({ type: 'response', status: 200, body: { enabled: false } });
});

test('serves browser setup reads and install validation on the interactive socket', async () => {
    const client = await ready();
    const path = ROUTES.hostedBrowserSetup;
    const setup = await h.fetch(path);
    expect(setup.status).toBe(200);
    client.send({ type: 'request', id: 'read-setup', lane: 'interactive', method: 'GET', path });
    // A body verifies POST reaches the installer handler without touching system packages.
    client.send({ type: 'request', id: 'start-setup', lane: 'interactive', method: 'POST', path, body: {} });
    expect(await client.answer('read-setup')).toMatchObject({
        type: 'response',
        status: 200,
        body: await setup.json(),
    });
    expect(await client.answer('start-setup')).toMatchObject({ type: 'response', status: 400 });
});

test('runs a route that lifts the idle timeout of its HTTP connection', async () => {
    const folder = openFolder(h, { 'a.txt': 'needle' });
    const client = await ready();
    const body = { folderId: folder.folderId, query: 'needle' };
    client.send({
        type: 'request',
        id: 'search',
        lane: 'interactive',
        method: 'POST',
        path: `/v1/projects/${folder.project.id}/fs/search`,
        body,
    });
    const search = await client.answer('search');
    const http = await h.fetch(`/v1/projects/${folder.project.id}/fs/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    expect([search.status, search.body]).toEqual([http.status, await http.json()]);
});

test('passes a route refusal of the body on as its response', async () => {
    const client = await ready();
    client.send({
        type: 'request',
        id: 'bad',
        lane: 'control',
        method: 'POST',
        path: '/v1/commands',
        body: { type: 'nope' },
    });
    const bad = await client.answer('bad');
    expect([bad.type, bad.status, bad.body.error.code]).toEqual(['response', 400, 'invalid']);
});

test('serves only admitted routes: no shutdown, no streams, not through dot segments', async () => {
    const client = await ready();
    client.send({ type: 'request', id: 'shutdown', lane: 'control', method: 'POST', path: '/v1/shutdown' });
    client.send({
        type: 'request',
        id: 'dots',
        lane: 'control',
        method: 'POST',
        path: '/v1/projects/x/%2e%2e/%2e%2e/shutdown',
    });
    client.send({ type: 'request', id: 'events', lane: 'interactive', method: 'GET', path: '/v1/events' });
    client.send({
        type: 'request',
        id: 'pair',
        lane: 'control',
        method: 'POST',
        path: '/v1/backend-worker/pair',
        body: {},
    });
    const answers = await Promise.all(['shutdown', 'dots', 'events', 'pair'].map(id => client.answer(id)));
    expect(answers.map(answer => [answer.id, answer.code, answer.outcome])).toEqual([
        ['shutdown', 'unsupported_route', 'not_started'],
        ['dots', 'unsupported_route', 'not_started'],
        ['events', 'unsupported_route', 'not_started'],
        ['pair', 'unsupported_route', 'not_started'],
    ]);
    expect((await h.fetch('/v1/health')).status).toBe(200);
});

test('follows the change feed from a cursor and refuses one ahead of it', async () => {
    const client = await ready();
    const cursor = h.store.headCursor();
    client.send({ type: 'subscribe', id: 'feed', cursor });
    client.send({ type: 'subscribe', id: 'ahead', cursor: cursor + 1000 });
    await waitFor(() => client.frames.find(frame => frame.type === 'subscribed'), 'the subscription');
    const { id } = h.ok('project.add', { name: 'Fed' }).project;
    const event = await waitFor(
        () =>
            client.frames.find(
                frame =>
                    frame.type === 'event' &&
                    frame.event.data.type === 'project.upserted' &&
                    frame.event.projectId === id
            ),
        'the project event'
    );
    expect([event.event.cursor > cursor, client.frames.find(frame => frame.id === 'ahead')]).toEqual([
        true,
        { v: 1, type: 'resync', id: 'ahead', details: { reason: 'ahead', cursor: cursor + 1000, head: cursor } },
    ]);
});

test('refuses a socket past the daemon limit', async () => {
    const open = Array.from({ length: MAX_INTERACTIVE_SOCKETS }, () => connect());
    expect(await Promise.all(open.map(client => client.opened))).toEqual(Array(MAX_INTERACTIVE_SOCKETS).fill(true));
    expect(await connect().opened).toBe(false);
    open[0].socket.close();
    await open[0].closed;
    await new Promise(resolve => setTimeout(resolve, 100));
    const later = connect();
    expect(await later.opened).toBe(true);
});

test('closes on a frame that is not an envelope', async () => {
    const client = await ready();
    client.socket.send('not json');
    expect(await client.closed).toBe(1008);
});
