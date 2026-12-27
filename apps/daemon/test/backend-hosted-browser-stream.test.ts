import { afterAll, afterEach, expect, test } from 'bun:test';
import { terminalTokenProtocol } from '@clowdy/protocol';
import {
    decodeHostedBrowserStreamFrame,
    decodeHostedBrowserStreamServerMessage,
    encodeHostedBrowserStreamMessage,
    HOSTED_BROWSER_STREAM_SUBPROTOCOL,
    HOSTED_BROWSER_STREAM_VERSION,
} from '@clowdy/protocol/hostedBrowserStream';

import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs, waitFor } from './helpers';

import type { HostedBrowserStreamFrame, HostedBrowserStreamServerMessage } from '@clowdy/protocol/hostedBrowserStream';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

const chromiumAvailable = process.platform === 'linux' && !!process.env.CLOWDY_HOSTED_BROWSER;
const version = HOSTED_BROWSER_STREAM_VERSION;

test.skipIf(!chromiumAvailable)(
    'hosted Browser streams Chromium through the enrolled worker and Cloud relay',
    async () => {
        const f = await fixture({}, { web: { respond: () => undefined } });
        const { project } = openFolder(f.h);
        const page = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: req => {
                const next = new URL(req.url).pathname === '/next';
                return new Response(
                    next
                        ? '<h1>Next page</h1>'
                        : '<a href="/next" style="position:fixed;inset:0;display:block">Next page</a>',
                    { headers: { 'content-type': 'text/html' } }
                );
            },
        });
        cleanup.push(() => page.stop(true));

        const sessionId = crypto.randomUUID();
        const previewPath = `projects/${project.id}/browser-preview`;
        const health = (await (await f.remote(f.client.token, 'health')).json()) as {
            workspace: { operations: string[] };
        };
        expect(health.workspace.operations).toContain('hosted-browser-stream');
        const open = await f.remote(f.client.token, previewPath, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'open', sessionId, url: page.url.href }),
        });
        if (!open.ok) throw new Error(`Couldn't open fixture page (${open.status}): ${await open.text()}`);

        const query = new URLSearchParams({ sessionId, version: String(version) });
        const streamPath = `/v1/machines/${f.machine.id}/daemon/v1/${previewPath}/stream?${query}`;

        async function attach() {
            const socket = new WebSocket(f.url.replace(/^http/, 'ws') + streamPath, {
                protocols: [HOSTED_BROWSER_STREAM_SUBPROTOCOL, terminalTokenProtocol(f.client.token)],
                headers: { origin: f.url },
            } as never);
            socket.binaryType = 'arraybuffer';
            cleanup.push(() => socket.close());
            const frames: HostedBrowserStreamFrame[] = [];
            const messages: HostedBrowserStreamServerMessage[] = [];
            let failed = false;
            socket.onerror = () => {
                failed = true;
            };
            socket.onmessage = event => {
                if (typeof event.data === 'string') {
                    const message = decodeHostedBrowserStreamServerMessage(event.data);
                    if (message) messages.push(message);
                } else {
                    const frame = decodeHostedBrowserStreamFrame(new Uint8Array(event.data));
                    if (frame) frames.push(frame);
                }
            };
            await waitFor(() => socket.readyState === WebSocket.OPEN || failed, 'hosted Browser WebSocket');
            expect(socket.readyState).toBe(WebSocket.OPEN);
            expect(socket.protocol).toBe(HOSTED_BROWSER_STREAM_SUBPROTOCOL);
            const ack = (frame: HostedBrowserStreamFrame) =>
                socket.send(
                    encodeHostedBrowserStreamMessage({
                        type: 'ack',
                        version,
                        sequence: frame.sequence,
                    })
                );
            return { socket, frames, messages, ack };
        }

        const viewer = await attach();
        const first = await waitFor(() => viewer.frames.shift(), 'first Chromium frame');
        expect(first.url).toBe(page.url.href);
        expect(first.data[0]).toBe(0xff);
        viewer.ack(first);
        viewer.socket.send(
            encodeHostedBrowserStreamMessage({
                type: 'control',
                version,
                id: 1,
                inputEpoch: 0,
                revision: first.revision,
                action: { sessionId, action: 'click', x: 0.5, y: 0.5 },
            })
        );
        const result = await waitFor(() => viewer.messages.shift(), 'click result');
        expect(result).toMatchObject({ type: 'control-result', id: 1, status: 'ok' });
        const nextUrl = new URL('/next', page.url).href;
        await waitFor(() => {
            const frame = viewer.frames.shift();
            if (!frame) return false;
            viewer.ack(frame);
            return frame.url === nextUrl;
        }, 'navigation frame after click');
        viewer.socket.close();

        const reattached = await attach();
        expect((await waitFor(() => reattached.frames.shift(), 'reattached frame')).url).toBe(nextUrl);
        reattached.socket.send('{}');
        expect(await waitFor(() => reattached.messages.shift(), 'stream rejection through the relay')).toMatchObject({
            type: 'end',
            reason: 'invalid',
        });
        await waitFor(() => reattached.socket.readyState === WebSocket.CLOSED, 'malformed stream closed');

        const restored = await attach();
        expect((await waitFor(() => restored.frames.shift(), 'restored frame')).url).toBe(nextUrl);
        expect((await f.call(f.client.token, '/v1/session/revoke', 'POST')).status).toBe(200);
        await waitFor(() => restored.socket.readyState === WebSocket.CLOSED, 'revoked viewer closed');
    },
    20000
);
