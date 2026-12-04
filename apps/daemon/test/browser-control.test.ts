import { afterAll, expect, test } from 'bun:test';
import { terminalTokenProtocol } from '@clowdy/protocol';

import { browserTools } from '../src/runs/browser-tools';
import { cleanTempDirs, GateEngine, gateEngines, startHarness, waitFor } from './helpers';

import type { Chat, StreamItem } from '@clowdy/protocol';

afterAll(cleanTempDirs);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aNsAAAAASUVORK5CYII=';

test('authenticated desktop actions return and persist the capture for the originating run', async () => {
    const engine = new GateEngine();
    const h = await startHarness({}, { engines: gateEngines(engine) });
    try {
        const project = h.openRepo();
        const chat = (h.ok('chat.create', { projectId: project.id }) as { chat: Chat }).chat;
        const runId = (h.ok('chat.send', { chatId: chat.id, text: 'test' }) as { runId: string }).runId;
        await waitFor(() => h.run(runId).status === 'running', 'turn');
        const url = h.url.replace('http:', 'ws:') + '/v1/browser/control';
        const socket = new WebSocket(url, ['clowdy.browser.v1', terminalTokenProtocol(h.config.token)]);
        await new Promise<void>((resolve, reject) => {
            socket.onopen = () => resolve();
            socket.onerror = () => reject(new Error('Browser socket refused'));
        });
        socket.onmessage = event => {
            const message = JSON.parse(String(event.data));
            if (message.type === 'action')
                socket.send(
                    JSON.stringify({
                        type: 'result',
                        leaseId: message.leaseId,
                        actionId: message.actionId,
                        result: { url: message.action.url, image: { mimeType: 'image/png', data: png } },
                    })
                );
        };
        const open = browserTools(h.daemon.services.browser, h.run(runId)).find(tool => tool.name === 'browser_open');
        if (!open) throw new Error('Browser tool missing');
        const result = (await open.execute({ url: 'https://example.test/' }, new AbortController().signal)) as {
            leaseId: string;
            url: string;
        };
        const items = (await (await h.fetch(`/v1/runs/${runId}/items`)).json()) as StreamItem[];
        const item = items.find(item => item.body.kind === 'tool' && item.body.name === 'browser_open');
        expect({
            url: result.url,
            lease: typeof result.leaseId,
            image: item?.body.kind === 'tool' && item.body.images?.[0]?.mimeType,
        }).toEqual({
            url: 'https://example.test/',
            lease: 'string',
            image: 'image/png',
        });
        const other = (h.ok('chat.create', { projectId: project.id }) as { chat: Chat }).chat;
        const otherId = (h.ok('chat.send', { chatId: other.id, text: 'other' }) as { runId: string }).runId;
        await waitFor(() => h.run(otherId).status === 'running', 'other turn');
        const foreign = browserTools(h.daemon.services.browser, h.run(otherId)).find(
            tool => tool.name === 'browser_inspect'
        );
        if (!foreign) throw new Error('Browser tool missing');
        await expect(foreign.execute({ leaseId: result.leaseId }, new AbortController().signal)).rejects.toThrow();
        await expect(open.execute({ url: 'file:///etc/passwd' }, new AbortController().signal)).rejects.toThrow();
        socket.onmessage = event => {
            const message = JSON.parse(String(event.data));
            if (message.type === 'action') {
                socket.send(JSON.stringify({ type: 'takeover', leaseId: message.leaseId }));
                socket.send(
                    JSON.stringify({
                        type: 'result',
                        leaseId: message.leaseId,
                        actionId: message.actionId,
                        result: { url: 'https://example.test/', text: 'stale' },
                    })
                );
            }
        };
        const inspect = browserTools(h.daemon.services.browser, h.run(runId)).find(
            tool => tool.name === 'browser_inspect'
        );
        if (!inspect) throw new Error('Browser tool missing');
        await expect(inspect.execute({ leaseId: result.leaseId }, new AbortController().signal)).rejects.toThrow();
        const after = (await (await h.fetch(`/v1/runs/${runId}/items`)).json()) as StreamItem[];
        expect(after.some(item => item.body.kind === 'tool' && item.body.name === 'browser_inspect')).toBe(false);
        socket.close();
    } finally {
        await h.stop();
    }
});

test('browser socket rejects missing credentials and any web origin', async () => {
    const h = await startHarness();
    try {
        const endpoint = `${h.url}/v1/browser/control`;
        expect((await fetch(endpoint)).status).toBe(401);
        expect(
            (await fetch(endpoint, { headers: { authorization: `Bearer ${h.config.token}`, origin: 'app://clowdy' } }))
                .status
        ).toBe(403);
    } finally {
        await h.stop();
    }
});

test('ending a run revokes its pending browser action and rejects a stale reply', async () => {
    const engine = new GateEngine();
    const h = await startHarness({}, { engines: gateEngines(engine) });
    try {
        const project = h.openRepo();
        const chat = (h.ok('chat.create', { projectId: project.id }) as { chat: Chat }).chat;
        const runId = (h.ok('chat.send', { chatId: chat.id, text: 'end browser run' }) as { runId: string }).runId;
        await waitFor(() => engine.isStarted('end browser run'), 'engine');
        const socket = new WebSocket(h.url.replace('http:', 'ws:') + '/v1/browser/control', [
            'clowdy.browser.v1',
            terminalTokenProtocol(h.config.token),
        ]);
        await new Promise<void>((resolve, reject) => {
            socket.onopen = () => resolve();
            socket.onerror = () => reject(new Error('Browser socket refused'));
        });
        let request: { leaseId: string; actionId: string } | undefined;
        socket.onmessage = event => {
            const message = JSON.parse(String(event.data));
            if (message.type === 'action') request = message;
        };
        const open = browserTools(h.daemon.services.browser, h.run(runId)).find(tool => tool.name === 'browser_open');
        if (!open) throw new Error('Browser tool missing');
        const pending = open.execute({ url: 'https://example.test/' }, new AbortController().signal);
        await waitFor(() => request, 'browser request');
        engine.release('end browser run');
        await expect(pending).rejects.toThrow();
        const sent = request!;
        socket.send(
            JSON.stringify({
                type: 'result',
                leaseId: sent.leaseId,
                actionId: sent.actionId,
                result: { url: 'https://example.test/', image: { mimeType: 'image/png', data: png } },
            })
        );
        await waitFor(() => h.run(runId).status === 'succeeded', 'run completion');
        const items = (await (await h.fetch(`/v1/runs/${runId}/items`)).json()) as StreamItem[];
        expect(items.some(item => item.body.kind === 'tool' && item.body.name === 'browser_open')).toBe(false);
        socket.close();
    } finally {
        await h.stop();
    }
});
