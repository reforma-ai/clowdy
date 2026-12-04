import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BrowserBroker } from '../src/browser/broker';
import { ToolBridge } from '../src/engine/acp/bridge';
import { runMcpBridge } from '../src/engine/acp/mcp-stdio';
import {
    deferredAnswer,
    withResultDelivery,
    withResultFiles,
    withResultGuard,
    withResultImage,
} from '../src/engine/tool-result';
import { tool, until } from './acp-helpers';

const bridge = new ToolBridge();

afterEach(() => bridge.stop());

/** Runs the MCP server over an in-memory pipe: `send` writes a line to it, `received` is what it wrote back. */
function pipe(
    access: ReturnType<ToolBridge['register']>,
    fetcher: typeof fetch = fetch,
    write?: (line: string) => void | Promise<void>
) {
    const env = Object.fromEntries((access.server?.env ?? []).map(({ name, value }) => [name, value]));
    const lines: string[] = [];
    let push: (line: string) => void = () => undefined;
    let end: () => void = () => undefined;
    const input = (async function* () {
        const queue: string[] = [];
        let wake: (() => void) | undefined;

        push = line => {
            queue.push(line);
            wake?.();
        };
        end = () => push('\u0000end');

        for (;;) {
            while (queue.length === 0) {
                await new Promise<void>(resolve => {
                    wake = resolve;
                });
            }

            const next = queue.shift() as string;

            if (next === '\u0000end') {
                return;
            }

            yield `${next}\n`;
        }
    })();
    const done = runMcpBridge({
        input,
        write: line => (write ? write(line) : void lines.push(line)),
        env,
        fetch: fetcher,
    });

    return {
        send: (message: object) => push(JSON.stringify({ jsonrpc: '2.0', ...message })),
        received: () =>
            lines.map(
                line => JSON.parse(line) as { id?: number; result?: any; error?: { code: number; message: string } }
            ),
        finish: async () => {
            end();
            await done;
        },
    };
}

describe('the MCP server an agent starts', () => {
    test('releases takeover when the real relay dies while frozen output is blocked', async () => {
        const broker = new BrowserBroker();
        const messages: any[] = [];
        const desktop = { send: (message: unknown) => messages.push(message), close() {} };
        const owner = { runId: 'run', chatId: 'chat' };
        broker.connect(desktop);
        const opening = broker.open(owner, 'https://example.test/', new AbortController().signal);
        broker.reply(desktop, messages[0].leaseId, messages[0].actionId, { url: 'https://example.test/' });
        const { leaseId } = await opening;
        let permitAcquired = false;
        const result = withResultDelivery(
            withResultGuard({ text: 'x'.repeat(1024 * 1024) }, () => broker.valid(owner, leaseId)),
            () => {
                const release = broker.delivery(owner, leaseId);
                permitAcquired = !!release;
                return release;
            }
        );
        const access = bridge.register([tool('browser_inspect', async () => result)], new AbortController().signal);
        const env = Object.fromEntries((access.server?.env ?? []).map(({ name, value }) => [name, value]));
        const child = spawn(process.execPath, [join(import.meta.dir, '../src/engine/acp/mcp-stdio.ts')], {
            env: { ...process.env, ...env },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        const closed = once(child, 'close');
        child.stderr.resume();
        child.stdout.on('readable', () => undefined);
        try {
            child.stdin.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_inspect' } })}\n`
            );
            await until(() => permitAcquired && child.stdout.readableLength > 0, 'relay output stalled in pipe');
            broker.takeover(desktop, leaseId);
            expect(messages.some(message => message.type === 'released')).toBe(true);
            const exit = once(child, 'exit');
            child.kill('SIGKILL');
            await exit;
            broker.closeRun(owner.runId);
            const reconnectMessages: any[] = [];
            const reconnect = { send: (message: unknown) => reconnectMessages.push(message), close() {} };
            broker.connect(reconnect);
            broker.takeover(reconnect, leaseId);
            expect(reconnectMessages.some(message => message.type === 'released')).toBe(true);
        } finally {
            child.kill('SIGKILL');
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
            await closed;
            access.dispose();
        }
    });

    test('takeover releases while an already captured MCP image is still writing', async () => {
        const broker = new BrowserBroker();
        const messages: any[] = [];
        const desktop = { send: (message: unknown) => messages.push(message), close() {} };
        const owner = { runId: 'run', chatId: 'chat' };
        broker.connect(desktop);
        const opening = broker.open(owner, 'https://example.test/', new AbortController().signal);
        const request = messages[0];
        broker.reply(desktop, request.leaseId, request.actionId, { url: 'https://example.test/' });
        const { leaseId } = await opening;
        const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
        const result = withResultDelivery(
            withResultGuard(withResultImage({ url: 'https://example.test/' }, { mimeType: 'image/png', data }), () =>
                broker.valid(owner, leaseId)
            ),
            () => broker.delivery(owner, leaseId)
        );
        const access = bridge.register([tool('browser_screenshot', async () => result)], new AbortController().signal);
        access.setImageCapability(true);
        let writing = false;
        let delivered = '';
        let finishWrite: () => void = () => undefined;
        const mcp = pipe(access, fetch, async line => {
            writing = true;
            await new Promise<void>(resolve => {
                finishWrite = resolve;
            });
            delivered = line;
        });
        try {
            mcp.send({ id: 1, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } });
            await until(() => writing, 'delayed MCP write');
            broker.takeover(desktop, leaseId);
            expect(messages.some(message => message.type === 'released')).toBe(true);
            finishWrite();
            await until(() => !!delivered, 'frozen image delivered');
            expect(JSON.parse(delivered).result.content).toContainEqual({ type: 'image', mimeType: 'image/png', data });
        } finally {
            finishWrite();
            await mcp.finish();
            access.dispose();
        }
    });

    test('suppresses a response lost before parsing and releases its delivery', async () => {
        const broker = new BrowserBroker();
        const messages: any[] = [];
        const desktop = { send: (message: unknown) => messages.push(message), close() {} };
        const owner = { runId: 'run', chatId: 'chat' };
        broker.connect(desktop);
        const opening = broker.open(owner, 'https://example.test/', new AbortController().signal);
        broker.reply(desktop, messages[0].leaseId, messages[0].actionId, { url: 'https://example.test/' });
        const { leaseId } = await opening;
        const result = withResultDelivery(
            withResultGuard({ url: 'https://example.test/' }, () => broker.valid(owner, leaseId)),
            () => broker.delivery(owner, leaseId)
        );
        const access = bridge.register([tool('browser_screenshot', async () => result)], new AbortController().signal);
        const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const response = await fetch(input, init);
            if (String(input).endsWith('/call')) {
                broker.takeover(desktop, leaseId);
                expect(messages.some(message => message.type === 'released')).toBe(true);
                throw new Error('Response lost');
            }
            return response;
        }) as typeof fetch;
        const mcp = pipe(access, fetcher);
        try {
            mcp.send({ id: 1, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } });
            await until(() => messages.some(message => message.type === 'released'), 'suppression ack');
            expect(mcp.received()[0].result.isError).toBe(true);
        } finally {
            await mcp.finish();
            access.dispose();
        }
    });

    test('an early suppression prevents the delayed call from starting', async () => {
        let invoked = false;
        const access = bridge.register(
            [
                tool('browser_inspect', async () => {
                    invoked = true;
                    return {};
                }),
            ],
            new AbortController().signal
        );
        const env = Object.fromEntries((access.server?.env ?? []).map(({ name, value }) => [name, value]));
        const headers = { authorization: `Bearer ${env.CLOWDY_BRIDGE_TOKEN}`, 'content-type': 'application/json' };
        const ticket = crypto.randomUUID();
        try {
            const ack = await fetch(`${env.CLOWDY_BRIDGE_URL}/delivery-ack`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ ticket }),
            });
            const call = await fetch(`${env.CLOWDY_BRIDGE_URL}/call`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ name: 'browser_inspect', deliveryId: ticket }),
            });
            expect({
                status: ack.status,
                error: ((await call.json()) as { isError: boolean }).isError,
                invoked,
            }).toEqual({ status: 204, error: true, invoked: false });
        } finally {
            access.dispose();
        }
    });
    test('does not publish a capture when control is revoked while preparing the result', async () => {
        let active = true;
        const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
        const result = withResultGuard(
            withResultImage(
                {
                    toJSON() {
                        queueMicrotask(() => {
                            active = false;
                        });
                        return { url: 'https://example.test/' };
                    },
                },
                { mimeType: 'image/png', data }
            ),
            () => active
        );
        const access = bridge.register([tool('browser_screenshot', async () => result)], new AbortController().signal);
        access.setImageCapability(true);
        const mcp = pipe(access);
        try {
            mcp.send({ id: 1, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } });
            await until(() => mcp.received().length === 1, 'revoked screenshot');
            expect(mcp.received()[0].result).toEqual({
                isError: true,
                content: [{ type: 'text', text: 'Browser control was revoked' }],
            });
        } finally {
            await mcp.finish();
            access.dispose();
        }
    });

    test.each([true, false])('returns a capture only to an image-capable session: %s', async capable => {
        const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
        const result = withResultImage({ url: 'https://example.test/' }, { mimeType: 'image/png', data });
        const access = bridge.register([tool('browser_screenshot', async () => result)], new AbortController().signal);
        access.setImageCapability(capable);
        const mcp = pipe(access);
        try {
            mcp.send({ id: 1, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } });
            await until(() => mcp.received().length === 1, 'screenshot result');
            expect(mcp.received()[0].result.content).toEqual([
                { type: 'text', text: JSON.stringify({ url: 'https://example.test/' }) },
                ...(capable ? [{ type: 'image', mimeType: 'image/png', data }] : []),
            ]);
        } finally {
            await mcp.finish();
            access.dispose();
        }
    });

    test('rejects malformed and oversized in-memory captures', () => {
        expect(() => withResultImage({}, { mimeType: 'image/png', data: 'not-base64' })).toThrow();
        const bytes = Buffer.alloc(3 * 1024 * 1024 + 1);
        Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex').copy(bytes);
        expect(() => withResultImage({}, { mimeType: 'image/png', data: bytes.toString('base64') })).toThrow();
    });

    test('a capture and an uploaded image are both returned in one result', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'clowdy-capture-'));
        const path = join(dir, 'attachment.png');
        const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
        const bytes = Buffer.from(data, 'base64');
        await writeFile(path, bytes);
        const result = withResultImage(
            withResultFiles({ answer: 'ok' }, [{ path, mediaType: 'image/png', size: bytes.length }]),
            { mimeType: 'image/png', data }
        );
        const access = bridge.register([tool('capture', async () => result)], new AbortController().signal);
        access.setImageCapability(true);
        const mcp = pipe(access);
        try {
            mcp.send({ id: 1, method: 'tools/call', params: { name: 'capture', arguments: {} } });
            await until(() => mcp.received().length === 1, 'capture result');
            expect(mcp.received()[0].result.content).toEqual([
                { type: 'text', text: '{"answer":"ok"}' },
                { type: 'image', mimeType: 'image/png', data },
                { type: 'text', text: `Attached image (attachment path: ${JSON.stringify(path)})` },
                { type: 'image', mimeType: 'image/png', data },
            ]);
        } finally {
            await mcp.finish();
            access.dispose();
            await rm(dir, { recursive: true, force: true });
        }
    });

    test('a deferred in-memory capture is exchanged once and canceled with its session', async () => {
        const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
        const controller = new AbortController();
        const access = bridge.register([tool('ask_user', async () => 'unused')], controller.signal, true);
        access.setImageCapability(true);
        const result = withResultImage({ answer: 'ok' }, { mimeType: 'image/png', data });
        const ticket = access.deferResult(result)!;
        const next = access.deferResult(result)!;
        const env = Object.fromEntries(access.server!.env.map(({ name, value }) => [name, value]));
        const exchange = (value: string) =>
            fetch(`${env.CLOWDY_BRIDGE_URL}/question-result`, {
                method: 'POST',
                headers: { authorization: `Bearer ${env.CLOWDY_BRIDGE_TOKEN}`, 'content-type': 'application/json' },
                body: JSON.stringify({ ticket: JSON.parse(value).clowdyResultTicket }),
            });
        try {
            expect((await (await exchange(ticket)).json()).content).toEqual([
                { type: 'text', text: '{"answer":"ok"}' },
                { type: 'image', mimeType: 'image/png', data },
            ]);
            expect((await exchange(ticket)).status).toBe(404);
            controller.abort();
            expect((await exchange(next)).status).toBe(404);
        } finally {
            access.dispose();
        }
    });

    test('elicitation exchanges a one-use session-bound ticket for an image result', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'clowdy-elicit-image-'));
        const path = join(dir, 'answer.png');
        const png = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=',
            'base64'
        );
        await writeFile(path, png);
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        access.setImageCapability(true);
        const answer = { answer: 'See attached file' };
        const ticket = access.deferResult(
            withResultFiles(answer, [{ path, mediaType: 'image/png', size: png.length }])
        );
        expect(ticket).toBeDefined();
        expect(ticket).not.toContain(png.toString('base64'));
        const mcp = pipe(access);
        try {
            mcp.send({ id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: {} } });
            await until(() => mcp.received().length === 1, 'elicitation request');
            mcp.send({
                id: (mcp.received()[0] as any).id,
                result: { action: 'accept', content: { clowdy_answer: ticket } },
            });
            await until(() => mcp.received().length === 2, 'question result');
            expect(mcp.received()[1].result.content).toEqual([
                { type: 'text', text: JSON.stringify(answer) },
                { type: 'text', text: `Attached image (attachment path: ${JSON.stringify(path)})` },
                { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
            ]);
            const ticketId = JSON.parse(ticket!).clowdyResultTicket;
            const credentials = Object.fromEntries(access.server!.env.map(({ name, value }) => [name, value]));
            const replay = await fetch(`${credentials.CLOWDY_BRIDGE_URL}/question-result`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${credentials.CLOWDY_BRIDGE_TOKEN}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ ticket: ticketId }),
            });
            expect(replay.status).toBe(404);
        } finally {
            await mcp.finish();
            access.dispose();
            await rm(dir, { recursive: true, force: true });
        }
    });

    test('elicitation leaves a user answer that resembles a ticket unchanged', async () => {
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        access.setImageCapability(true);
        const forged = deferredAnswer('a'.repeat(64), JSON.stringify({ answer: 'wrong' }), 'another session');
        const mcp = pipe(access);
        try {
            mcp.send({ id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: {} } });
            await until(() => mcp.received().length === 1, 'elicitation request');
            mcp.send({
                id: (mcp.received()[0] as any).id,
                result: { action: 'accept', content: { clowdy_answer: forged } },
            });
            await until(() => mcp.received().length === 2, 'question result');
            expect(mcp.received()[1].result.content).toEqual([
                { type: 'text', text: JSON.stringify({ answer: forged }) },
            ]);
        } finally {
            await mcp.finish();
            access.dispose();
        }
    });

    test('question tickets are bounded, isolated between sessions, and invalid after cancellation', async () => {
        const controller = new AbortController();
        const first = bridge.register([tool('ask_user', async () => 'unused')], controller.signal, true);
        const second = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        first.setImageCapability(true);
        const result = withResultFiles({ answer: 'See attached file' }, [
            { path: '/missing.png', mediaType: 'image/png', size: 1 },
        ]);
        const tickets = Array.from({ length: 16 }, () => first.deferResult(result));
        expect(tickets.every(Boolean)).toBe(true);
        expect(first.deferResult(result)).toBeUndefined();
        const ticket = JSON.parse(tickets[0]!).clowdyResultTicket;
        const env = (access: typeof first) =>
            Object.fromEntries(access.server!.env.map(({ name, value }) => [name, value]));
        const request = (access: typeof first) => {
            const creds = env(access);
            return fetch(`${creds.CLOWDY_BRIDGE_URL}/question-result`, {
                method: 'POST',
                headers: { authorization: `Bearer ${creds.CLOWDY_BRIDGE_TOKEN}`, 'content-type': 'application/json' },
                body: JSON.stringify({ ticket }),
            });
        };
        try {
            expect((await request(second)).status).toBe(404);
            expect((await request(first)).status).toBe(200);
            expect((await request(first)).status).toBe(404);
            expect(first.deferResult(result)).toBeDefined();
            controller.abort();
            expect(first.deferResult(result)).toBeUndefined();
            const canceledTicket = JSON.parse(tickets[1]!).clowdyResultTicket;
            const creds = env(first);
            expect(
                (
                    await fetch(`${creds.CLOWDY_BRIDGE_URL}/question-result`, {
                        method: 'POST',
                        headers: {
                            authorization: `Bearer ${creds.CLOWDY_BRIDGE_TOKEN}`,
                            'content-type': 'application/json',
                        },
                        body: JSON.stringify({ ticket: canceledTicket }),
                    })
                ).status
            ).toBe(404);
        } finally {
            first.dispose();
            second.dispose();
        }
    });

    test('an expired question ticket cannot be exchanged', async () => {
        const clock = spyOn(Date, 'now');
        clock.mockReturnValue(1000);
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        access.setImageCapability(true);
        const result = withResultFiles({ answer: 'See attached file' }, [
            { path: '/missing.png', mediaType: 'image/png', size: 1 },
        ]);
        try {
            const ticket = access.deferResult(result);
            expect(ticket).toBeDefined();
            clock.mockReturnValue(1000 + 5 * 60 * 1000);
            const creds = Object.fromEntries(access.server!.env.map(({ name, value }) => [name, value]));
            const expired = await fetch(`${creds.CLOWDY_BRIDGE_URL}/question-result`, {
                method: 'POST',
                headers: { authorization: `Bearer ${creds.CLOWDY_BRIDGE_TOKEN}`, 'content-type': 'application/json' },
                body: JSON.stringify({ ticket: JSON.parse(ticket!).clowdyResultTicket }),
            });
            expect(expired.status).toBe(404);
        } finally {
            access.dispose();
            clock.mockRestore();
        }
    });

    test('an unavailable question ticket falls back to the original answer with file paths', async () => {
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        access.setImageCapability(true);
        const answer = { answer: 'See /tmp/image.png' };
        const ticket = access.deferResult(
            withResultFiles(answer, [{ path: '/tmp/image.png', mediaType: 'image/png', size: 1 }])
        );
        const creds = Object.fromEntries(access.server!.env.map(({ name, value }) => [name, value]));
        const consumed = await fetch(`${creds.CLOWDY_BRIDGE_URL}/question-result`, {
            method: 'POST',
            headers: { authorization: `Bearer ${creds.CLOWDY_BRIDGE_TOKEN}`, 'content-type': 'application/json' },
            body: JSON.stringify({ ticket: JSON.parse(ticket!).clowdyResultTicket }),
        });
        expect(consumed.status).toBe(200);
        const mcp = pipe(access);
        try {
            mcp.send({ id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: {} } });
            await until(() => mcp.received().length === 1, 'elicitation request');
            mcp.send({
                id: (mcp.received()[0] as any).id,
                result: { action: 'accept', content: { clowdy_answer: ticket } },
            });
            await until(() => mcp.received().length === 2, 'question result');
            expect(mcp.received()[1].result.content).toEqual([{ type: 'text', text: JSON.stringify(answer) }]);
        } finally {
            await mcp.finish();
            access.dispose();
        }
    });

    test('canceling a question while retrieving its images does not send a late result', async () => {
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        access.setImageCapability(true);
        const ticket = access.deferResult(
            withResultFiles({ answer: 'See image' }, [{ path: '/tmp/x.png', mediaType: 'image/png', size: 1 }])
        );
        let requested = false;
        const fetching: typeof fetch = Object.assign(
            (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
                if (!String(input).endsWith('/question-result')) return fetch(input, init);
                requested = true;
                return new Promise<Response>((_resolve, reject) =>
                    init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
                );
            },
            { preconnect: fetch.preconnect }
        );
        const mcp = pipe(access, fetching);
        try {
            mcp.send({ id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: {} } });
            await until(() => mcp.received().length === 1, 'elicitation request');
            mcp.send({
                id: (mcp.received()[0] as any).id,
                result: { action: 'accept', content: { clowdy_answer: ticket } },
            });
            await until(() => requested, 'image retrieval');
            mcp.send({ method: 'notifications/cancelled', params: { requestId: 1 } });
            await Bun.sleep(50);
            expect(mcp.received()).toHaveLength(1);
        } finally {
            await mcp.finish();
            access.dispose();
        }
    });

    test.each([true, false])(
        'returns image question attachments only when the session accepts images: %s',
        async capable => {
            const dir = await mkdtemp(join(tmpdir(), 'clowdy-answer-image-'));
            const path = join(dir, 'answer.png');
            const png = Buffer.from(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=',
                'base64'
            );
            await writeFile(path, png);
            const answer = { answer: 'See the file' };
            const access = bridge.register(
                [
                    tool('ask_user', async () =>
                        withResultFiles(answer, [{ path, mediaType: 'image/png', size: png.length }])
                    ),
                ],
                new AbortController().signal
            );
            access.setImageCapability(capable);
            const mcp = pipe(access);
            try {
                mcp.send({ id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: {} } });
                await until(() => mcp.received().length === 1, 'question result');
                const content = mcp.received()[0].result.content;
                expect(content.map((block: { type: string }) => block.type)).toEqual(
                    capable ? ['text', 'text', 'image'] : ['text']
                );
                expect(content[0].text).toBe(JSON.stringify(answer));
                if (capable)
                    expect(content[2]).toEqual({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
            } finally {
                await mcp.finish();
                access.dispose();
                await rm(dir, { recursive: true, force: true });
            }
        }
    );
    test('reports an elicitation error as a failure rather than a cancelled question', async () => {
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        const mcp = pipe(access);
        mcp.send({ id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: {} } });
        await until(() => mcp.received().length === 1, 'elicitation request');
        mcp.send({
            id: (mcp.received()[0] as any).id,
            error: { code: -32603, message: 'Question service unavailable' },
        });
        await until(() => mcp.received().length === 2, 'tool failure');
        expect(mcp.received()[1].result).toMatchObject({
            isError: true,
            content: [{ type: 'text', text: expect.stringContaining('Question service unavailable') }],
        });
        await mcp.finish();
        access.dispose();
    });

    test('reports a declined question as cancelled', async () => {
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        const mcp = pipe(access);
        mcp.send({ id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: {} } });
        await until(() => mcp.received().length === 1, 'elicitation request');
        mcp.send({ id: (mcp.received()[0] as any).id, result: { action: 'decline' } });
        await until(() => mcp.received().length === 2, 'tool answer');
        expect(mcp.received()[1].result).toMatchObject({
            isError: true,
            content: [{ type: 'text', text: 'The question was cancelled' }],
        });
        await mcp.finish();
        access.dispose();
    });

    test('reports an accepted question without an answer as a failure', async () => {
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        const mcp = pipe(access);
        mcp.send({ id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: {} } });
        await until(() => mcp.received().length === 1, 'elicitation request');
        mcp.send({ id: (mcp.received()[0] as any).id, result: { action: 'accept', content: {} } });
        await until(() => mcp.received().length === 2, 'tool answer');
        expect(mcp.received()[1].result).toMatchObject({
            isError: true,
            content: [{ type: 'text', text: expect.stringContaining('Could not show the question') }],
        });
        await mcp.finish();
        access.dispose();
    });
    test('forwards a question as an elicitation and returns the answer', async () => {
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        const mcp = pipe(access);
        mcp.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
        mcp.send({
            id: 2,
            method: 'tools/call',
            params: {
                name: 'ask_user',
                arguments: { title: 'Choose?', description: 'Context', options: [{ id: 'a', label: 'A' }] },
            },
        });
        await until(() => mcp.received().length === 2, 'elicitation request');
        const request = mcp.received()[1] as any;
        expect(request.method).toBe('elicitation/create');
        expect(JSON.parse(request.params.requestedSchema.properties.clowdy_answer.description).title).toBe('Choose?');
        mcp.send({ id: request.id, result: { action: 'accept', content: { clowdy_answer: 'A' } } });
        await until(() => mcp.received().length === 3, 'tool answer');
        expect(mcp.received()[2].result.content[0].text).toBe('{"answer":"A"}');
        await mcp.finish();
        access.dispose();
    });

    test('ends a pending elicitation when the agent disconnects', async () => {
        const access = bridge.register([tool('ask_user', async () => 'unused')], new AbortController().signal, true);
        const mcp = pipe(access);
        mcp.send({
            id: 1,
            method: 'tools/call',
            params: {
                name: 'ask_user',
                arguments: { title: 'Choose?', description: 'Context', options: [{ id: 'a', label: 'A' }] },
            },
        });
        await until(() => mcp.received().length === 1, 'elicitation request');
        await mcp.finish();
        expect(mcp.received()).toHaveLength(2);
        access.dispose();
    });

    test("answers initialize, ping and tools/list with the session's tools", async () => {
        const access = bridge.register(
            [tool('task_list', async () => 'ok'), tool('task_get', async () => 'ok')],
            new AbortController().signal
        );
        const mcp = pipe(access);

        mcp.send({
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } },
        });
        mcp.send({ method: 'notifications/initialized' });
        mcp.send({ id: 2, method: 'ping' });
        mcp.send({ id: 3, method: 'tools/list' });
        await until(() => mcp.received().length === 3, 'three answers');
        await mcp.finish();

        const [initialize, ping, list] = mcp.received();

        expect(initialize.result).toMatchObject({
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'clowdy' },
        });
        expect(ping.result).toEqual({});
        expect(list.result.tools.map((entry: { name: string }) => entry.name)).toEqual(['task_list', 'task_get']);
        expect(list.result.tools[0]).toMatchObject({
            description: 'The task_list tool',
            inputSchema: { type: 'object' },
        });
    });

    test('runs a call in the daemon: a result is text, a throw is an error result, an unknown tool says so', async () => {
        const access = bridge.register(
            [
                tool('echo', async input => ({ got: input })),
                tool('nothing', async () => undefined),
                tool('boom', async () => {
                    throw new Error('It broke');
                }),
            ],
            new AbortController().signal
        );
        const mcp = pipe(access);

        mcp.send({ id: 1, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } });
        mcp.send({ id: 2, method: 'tools/call', params: { name: 'nothing' } });
        mcp.send({ id: 3, method: 'tools/call', params: { name: 'boom', arguments: {} } });
        mcp.send({ id: 4, method: 'tools/call', params: { name: 'nope' } });
        mcp.send({ id: 5, method: 'resources/list' });
        await until(() => mcp.received().length === 5, 'five answers');
        await mcp.finish();

        const byId = Object.fromEntries(mcp.received().map(message => [message.id, message]));

        expect(byId[1].result).toEqual({ content: [{ type: 'text', text: '{"got":{"a":1}}' }] });
        expect(byId[2].result).toEqual({ content: [{ type: 'text', text: 'ok' }] });
        expect(byId[3].result).toEqual({ content: [{ type: 'text', text: 'It broke' }], isError: true });
        expect(byId[4].result).toMatchObject({ isError: true, content: [{ text: 'Unknown tool nope' }] });
        expect(byId[5].error).toMatchObject({ code: -32601 });
    });

    test('a cancel notification stops the call that is running', async () => {
        let entered = false;
        let aborted = false;
        const access = bridge.register(
            [
                tool(
                    'slow',
                    (_input, signal) =>
                        new Promise((_resolve, reject) => {
                            entered = true;
                            signal.addEventListener('abort', () => {
                                aborted = true;
                                reject(new Error('stopped'));
                            });
                        })
                ),
            ],
            new AbortController().signal
        );
        const mcp = pipe(access);

        mcp.send({ id: 7, method: 'tools/call', params: { name: 'slow' } });
        await until(() => entered, 'the call to reach the tool');
        mcp.send({ method: 'notifications/cancelled', params: { requestId: 7 } });
        await until(() => aborted, 'the tool to be aborted');
        await mcp.finish();

        expect(mcp.received()).toEqual([]);
    });
});

describe('the bridge listener', () => {
    test("refuses a caller without the session's token, and stops answering when the session ends", async () => {
        const access = bridge.register([tool('echo', async () => 'hi')], new AbortController().signal);
        const url = access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_URL')?.value as string;
        const token = access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_TOKEN')?.value as string;
        const headers = { authorization: `Bearer ${token}` };

        expect((await fetch(`${url}/tools`)).status).toBe(401);
        expect((await fetch(`${url}/tools`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
        expect((await fetch(`${url}/tools`, { headers })).status).toBe(200);

        access.dispose();

        expect((await fetch(`${url}/tools`, { headers })).status).toBe(401);
    });

    test('a call without a usable body is refused as a bad request', async () => {
        const access = bridge.register([tool('echo', async () => 'hi')], new AbortController().signal);
        const url = access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_URL')?.value as string;
        const token = access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_TOKEN')?.value as string;
        const post = (body?: string) =>
            fetch(`${url}/call`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body });

        expect((await post()).status).toBe(400);
        expect((await post('{ nope')).status).toBe(400);
        expect((await post('null')).status).toBe(400);
        expect((await post('{"arguments":{}}')).status).toBe(400);
        expect((await post('{"name":"echo"}')).status).toBe(200);
    });

    test('ending the session also ends a call still in flight', async () => {
        let entered = false;
        let aborted = false;
        const access = bridge.register(
            [
                tool(
                    'slow',
                    (_input, signal) =>
                        new Promise((_resolve, reject) => {
                            entered = true;
                            signal.addEventListener('abort', () => {
                                aborted = true;
                                reject(new Error('session over'));
                            });
                        })
                ),
            ],
            new AbortController().signal
        );
        const url = access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_URL')?.value as string;
        const token = access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_TOKEN')?.value as string;
        const call = fetch(`${url}/call`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
            body: '{"name":"slow"}',
        });

        await until(() => entered, 'the call to reach the tool');
        access.dispose();

        expect(await (await call).json()).toEqual({ isError: true, text: 'session over' });
        expect(aborted).toBe(true);
    });

    test("the daemon's own abort ends a call in flight", async () => {
        const controller = new AbortController();
        let entered = false;
        let aborted = false;
        const access = bridge.register(
            [
                tool(
                    'slow',
                    (_input, signal) =>
                        new Promise((_resolve, reject) => {
                            entered = true;
                            signal.addEventListener('abort', () => {
                                aborted = true;
                                reject(new Error('run cancelled'));
                            });
                        })
                ),
            ],
            controller.signal
        );
        const mcp = pipe(access);

        mcp.send({ id: 1, method: 'tools/call', params: { name: 'slow' } });
        await until(() => entered, 'the call to reach the tool');
        controller.abort();
        await until(() => mcp.received().length === 1, 'the answer');
        await mcp.finish();

        expect(aborted).toBe(true);
        expect(mcp.received()[0].result).toEqual({ content: [{ type: 'text', text: 'run cancelled' }], isError: true });
    });
});

describe('the shell commands of a session', () => {
    /** A tool that is also a shell command (`ToolDefinition.cli`). */
    const command = (name: string, positional?: string[]) => ({
        ...tool(name, async input => ({ ran: name, input })),
        cli: positional ? { positional } : {},
    });

    test('are left out of the MCP list, listed for the CLI with their positional fields, and run by the same call with the same credential', async () => {
        const access = bridge.register(
            [
                tool('task_list', async () => 'tasks'),
                command('thread_tell', ['thread', 'message']),
                command('thread_list'),
            ],
            new AbortController().signal
        );
        const mcp = pipe(access);

        mcp.send({ id: 1, method: 'tools/list' });
        await until(() => mcp.received().length === 1, 'the MCP list');
        await mcp.finish();

        expect(mcp.received()[0].result.tools.map((entry: { name: string }) => entry.name)).toEqual(['task_list']);

        const { url, auth } = access.cli as { url: string; auth: string };
        const headers = { authorization: `Bearer ${auth}` };

        // The CLI's credential is the session's one token, on the same listener.
        expect(url).toBe(access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_URL')?.value as string);
        expect(auth).toBe(access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_TOKEN')?.value as string);
        expect(await (await fetch(`${url}/cli/tools`, { headers })).json()).toEqual({
            tools: [
                {
                    name: 'thread_tell',
                    description: 'The thread_tell tool',
                    inputSchema: { type: 'object', properties: {} },
                    positional: ['thread', 'message'],
                },
                {
                    name: 'thread_list',
                    description: 'The thread_list tool',
                    inputSchema: { type: 'object', properties: {} },
                    positional: [],
                },
            ],
        });

        const call = async (name: string) =>
            (
                await fetch(`${url}/call`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ name, arguments: { a: 1 } }),
                })
            ).json();

        expect(await call('thread_tell')).toEqual({ isError: false, text: '{"ran":"thread_tell","input":{"a":1}}' });
        expect(await call('task_list')).toEqual({ isError: false, text: 'tasks' });
    });

    test('a session of shell commands only names no MCP server, one without them gets no CLI access, and the CLI listing needs the credential', async () => {
        const commands = bridge.register([command('thread_list')], new AbortController().signal);
        const tools = bridge.register([tool('task_list', async () => 'tasks')], new AbortController().signal);

        expect(commands.server).toBeUndefined();
        expect(commands.cli).toEqual({
            url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
            auth: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
        expect(tools.server).toBeDefined();
        expect(tools.cli).toBeUndefined();

        const { url, auth } = commands.cli as { url: string; auth: string };

        expect((await fetch(`${url}/cli/tools`)).status).toBe(401);
        expect((await fetch(`${url}/cli/tools`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
        expect((await fetch(`${url}/tools`, { headers: { authorization: `Bearer ${auth}` } })).status).toBe(200);
        expect(await (await fetch(`${url}/tools`, { headers: { authorization: `Bearer ${auth}` } })).json()).toEqual({
            tools: [],
        });

        commands.dispose();

        expect((await fetch(`${url}/cli/tools`, { headers: { authorization: `Bearer ${auth}` } })).status).toBe(401);
        expect(
            (
                await fetch(`${url}/call`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${auth}` },
                    body: '{"name":"thread_list"}',
                })
            ).status
        ).toBe(401);
    });
});
