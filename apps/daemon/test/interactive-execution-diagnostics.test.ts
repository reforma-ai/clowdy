import { expect, test } from 'bun:test';

import { HttpTransport } from '../../desktop/src/renderer/daemon/httpTransport';
import { InteractiveSession } from '../src/http/interactive-session';

import type { CommunicationStatus } from '../../desktop/src/renderer/daemon/transport';

// A controlled route delay isolates execution from network delay, without Git credentials or user data
test('a held Git route is executing while other foreground requests remain responsive', async () => {
    let finish!: () => void;
    const held = new Promise<void>(resolve => {
        finish = resolve;
    });
    let writes = 0;
    const server = Bun.serve<{ session: InteractiveSession }>({
        port: 0,
        fetch(request, server) {
            if (new URL(request.url).pathname === '/health') return Response.json({ ok: true });
            if (server.upgrade(request, { data: {} as { session: InteractiveSession } })) return;
            return new Response(null, { status: 404 });
        },
        websocket: {
            open(ws) {
                ws.data.session = new InteractiveSession(
                    {
                        send: text => ws.send(text),
                        bufferedAmount: () => 0,
                        close: (code, reason) => ws.close(code, reason),
                    },
                    {
                        protocol: 2,
                        admit: () => ['control', 'interactive', 'background'],
                        dispatch: async request => {
                            if (request.method === 'POST') {
                                writes++;
                                await held;
                                return Response.json({ ok: true });
                            }
                            return Response.json({ ok: true });
                        },
                    }
                );
                ws.data.session.open();
            },
            message: (ws, message) => ws.data.session.message(message),
            close: ws => ws.data.session.closedBySocket(),
        },
    });
    const transport = new HttpTransport({ url: `http://127.0.0.1:${server.port}`, token: 'fixture' });
    const statuses: CommunicationStatus[] = [];
    transport.subscribeCommunication(status => statuses.push(status));
    const started = performance.now();
    const operation = transport.pushGit('prj_fixture', { folderId: 'fld_fixture' });
    try {
        await Bun.sleep(10_500);
        const snapshotStarted = performance.now();
        // The snapshot request uses the same foreground socket as the held mutation
        const snapshot = await transport.getRootSnapshot();
        const snapshotMs = performance.now() - snapshotStarted;
        expect(snapshot).toEqual({ ok: true });
        const chatStarted = performance.now();
        expect(await transport.getItems({ chatId: 'cht_fixture' })).toEqual({ ok: true });
        const chatMs = performance.now() - chatStarted;
        const healthStarted = performance.now();
        expect(await (await fetch(`http://127.0.0.1:${server.port}/health`)).json()).toEqual({ ok: true });
        const healthMs = performance.now() - healthStarted;
        expect(chatMs).toBeLessThan(1000);
        expect(healthMs).toBeLessThan(1000);
        expect(snapshotMs).toBeLessThan(1000);
        expect(statuses.flatMap(status => status.requests)).toEqual([]);
        finish();
        await operation;
        expect(writes).toBe(1);
        console.log(
            JSON.stringify({
                heldMs: Math.round(performance.now() - started),
                snapshotMs: Math.round(snapshotMs),
                chatMs: Math.round(chatMs),
                healthMs: Math.round(healthMs),
                slowWarnings: statuses.flatMap(status => status.requests).length,
                writes,
            })
        );
    } finally {
        finish();
        transport.close();
        server.stop(true);
    }
}, 20_000);
