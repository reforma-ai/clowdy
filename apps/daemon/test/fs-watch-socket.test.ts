import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { terminalTokenProtocol } from '@clowdy/protocol';

import { openFolder } from './fs-helpers';
import { cleanTempDirs, Harness, startHarness, waitFor } from './helpers';

import type { OpenFolder } from './fs-helpers';

let h: Harness;
const sockets: WebSocket[] = [];

beforeEach(async () => {
    h = await startHarness({}, { heartbeatMs: 50 });
});
afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await h.stop();
});
afterAll(cleanTempDirs);

function connect(folder: OpenFolder, token = h.config.token, origin = 'app://clowdy') {
    const address = `${h.url.replace('http:', 'ws:')}/v1/projects/${folder.project.id}/fs/watch-socket?folderId=${folder.folderId}`;
    const socket = new WebSocket(address, {
        protocols: ['clowdy.fs-watch.v1', terminalTokenProtocol(token)],
        headers: { origin },
    } as never);
    const messages: string[] = [];
    socket.onmessage = event => messages.push(String(event.data));
    sockets.push(socket);
    return {
        socket,
        messages,
        opened: new Promise<boolean>(resolve => {
            socket.onopen = () => resolve(true);
            socket.onerror = () => resolve(false);
        }),
    };
}

test('many authenticated watches deliver changes and release the watcher on cancellation', async () => {
    const folder = openFolder(h, { 'a.txt': 'a' });
    const clients = Array.from({ length: 8 }, () => connect(folder));
    expect(await Promise.all(clients.map(client => client.opened))).toEqual(Array(8).fill(true));
    await waitFor(
        () => clients.every(client => client.messages.some(message => message.includes('heartbeat'))),
        'heartbeats'
    );
    expect((await h.fetch('/v1/health')).status).toBe(200);
    writeFileSync(join(folder.dir, 'new.txt'), 'hello');
    await waitFor(
        () => clients.every(client => client.messages.some(message => message.includes('new.txt'))),
        'changes'
    );
    for (const client of clients) client.socket.close();
    await waitFor(
        () => (folder.fs as unknown as { watches: Map<string, unknown> }).watches.size === 0,
        'watch cancellation'
    );
});

test('rejects an invalid bearer and an untrusted origin', async () => {
    const folder = openFolder(h);
    expect(await connect(folder, 'wrong').opened).toBe(false);
    expect(await connect(folder, h.config.token, 'https://evil.example').opened).toBe(false);
});
