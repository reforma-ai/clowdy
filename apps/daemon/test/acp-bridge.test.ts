import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION } from '@clowdy/protocol';

import { BrowserBroker } from '../src/browser/broker';
import { runCli } from '../src/cli/clowdy';
import { ToolBridge } from '../src/engine/acp/bridge';
import { runMcpBridge } from '../src/engine/acp/mcp-stdio';
import { deferredAnswer, withResultFiles, withResultImage } from '../src/engine/tool-result';
import { browserTools, computerCleanupTool } from '../src/runs/browser-tools';
import { askUserTool } from '../src/runs/run-tools';
import { tool, until } from './acp-helpers';

import type { Run } from '@clowdy/protocol';
import type { BrowserConnection } from '../src/browser/broker';
import type { ToolDeps } from '../src/runs/tool-kit';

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
    test('identical MCP calls reach the daemon without their transport request IDs', async () => {
        const access = bridge.register([tool('echo', async input => input)], new AbortController().signal);
        const bodies: unknown[] = [];
        const forwarding = Object.assign(
            async (...args: Parameters<typeof fetch>) => {
                const [input, init] = args;
                if (String(input).endsWith('/call')) bodies.push(JSON.parse(String(init?.body)));
                return fetch(input, init);
            },
            { preconnect: fetch.preconnect }
        );
        const mcp = pipe(access, forwarding);
        try {
            mcp.send({ id: 'request-a', method: 'tools/call', params: { name: 'echo', arguments: { title: 'Same' } } });
            mcp.send({ id: 'request-b', method: 'tools/call', params: { name: 'echo', arguments: { title: 'Same' } } });
            await until(() => mcp.received().length === 2, 'both calls');
            expect(bodies).toEqual([
                { name: 'echo', arguments: { title: 'Same' } },
                { name: 'echo', arguments: { title: 'Same' } },
            ]);
        } finally {
            await mcp.finish();
            access.dispose();
        }
    });
    test('the browser tool carries its text and only its requested capture through MCP', async () => {
        const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
        const broker = new BrowserBroker();
        const connection: BrowserConnection = {
            send(message) {
                if (message.type === 'native-computer') {
                    queueMicrotask(() =>
                        broker.nativeReply(
                            connection,
                            message.actionId,
                            JSON.stringify({
                                isError: false,
                                content:
                                    message.name === 'screenshot'
                                        ? [{ type: 'image', mimeType: 'image/png', data }]
                                        : [{ type: 'text', text: 'Fixture' }],
                            })
                        )
                    );
                    return;
                }
                if (message.type !== 'action') return;
                queueMicrotask(() =>
                    broker.reply(
                        connection,
                        message.leaseId,
                        message.actionId,
                        message.action.type === 'context'
                            ? {
                                  generation: '00000000-0000-4000-8000-000000000001',
                                  top: {
                                      kind: 'site',
                                      origin: 'https://example.test',
                                      generation: '00000000-0000-4000-8000-000000000002',
                                  },
                                  frames: [],
                                  complete: false,
                              }
                            : {
                                  url: 'https://example.test/',
                                  title: 'Example',
                                  generation: 1,
                                  text: message.action.type === 'observe' ? 'page text' : undefined,
                                  uiImage: { mimeType: 'image/png', data },
                                  ...(message.action.type === 'screenshot'
                                      ? { image: { mimeType: 'image/png', data } }
                                      : {}),
                              }
                    )
                );
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const runs = { approveSite: async () => true } as unknown as Parameters<typeof browserTools>[2];
        // With the computer-use skill installed, the first call carries no guide ahead of its result.
        const tools = [
            ...browserTools(broker, { id: 'run-1', chatId: 'chat-1' } as Run, runs, undefined, true),
            computerCleanupTool(),
        ];
        const access = bridge.register(tools, new AbortController().signal);
        access.setImageCapability(true);
        const mcp = pipe(access);
        try {
            mcp.send({
                id: 1,
                method: 'tools/call',
                params: {
                    name: 'browser',
                    arguments: { title: 'Open page', code: 'await tab.goto("https://example.test/");' },
                },
            });
            await until(() => mcp.received().length === 1, 'first browser result');
            expect(mcp.received()[0].result.content).toHaveLength(1);
            mcp.send({
                id: 2,
                method: 'tools/call',
                params: {
                    name: 'browser',
                    arguments: { title: 'Capture', code: 'await tab.screenshot(); return "hello";' },
                },
            });
            await until(() => mcp.received().length === 2, 'capture result');
            expect(mcp.received()[1].result.content).toEqual([
                { type: 'text', text: 'hello' },
                { type: 'image', mimeType: 'image/png', data },
            ]);
            mcp.send({
                id: 3,
                method: 'tools/call',
                params: {
                    name: 'browser',
                    arguments: {
                        title: 'Two captures',
                        code: 'const a = await tab.screenshot(); const b = await tab.screenshot(); return [a, b];',
                    },
                },
            });
            await until(() => mcp.received().length === 3, 'two capture result');
            expect(mcp.received()[2].result.content).toEqual([
                { type: 'text', text: '["",""]' },
                { type: 'image', mimeType: 'image/png', data },
                { type: 'image', mimeType: 'image/png', data },
            ]);
            access.setImageCapability(false);
            const { url, auth } = access.cli!;
            const response = await fetch(`${url}/call`, {
                method: 'POST',
                headers: { authorization: `Bearer ${auth}` },
                body: JSON.stringify({
                    name: 'computer_js',
                    arguments: {
                        title: 'Capture',
                        code: 'var fixture = await cua.getApp("Fixture"); await fixture.getState(); await fixture.screenshot(); "hello";',
                    },
                }),
            });
            // getApp reads the app's accessibility state, which the call shows after its result.
            expect(await response.json()).toEqual({
                isError: false,
                text: 'hello\nFixture',
                content: [
                    { type: 'text', text: 'hello\nFixture' },
                    { type: 'image', mimeType: 'image/png', data },
                ],
            });
            let output = '';
            const exit = await runCli(
                [
                    'computer',
                    'js',
                    '--title',
                    'Capture',
                    '--code',
                    'var fixture = await cua.getApp("Fixture"); await fixture.getState(); await fixture.screenshot(); "hello";',
                    '--json',
                ],
                {
                    env: { CLOWDY_CLI_URL: url, CLOWDY_CLI_AUTH: auth },
                    fetch,
                    readText: () => '',
                    stdout: text => {
                        output = text;
                    },
                    stderr: () => {},
                }
            );
            const cli = JSON.parse(output) as { imagePath: string };
            try {
                expect(exit).toBe(0);
                expect((await readFile(cli.imagePath)).toString('base64')).toBe(data);
                const cleanup = await runCli(['computer', 'cleanup', '--path', cli.imagePath], {
                    env: { CLOWDY_CLI_URL: url, CLOWDY_CLI_AUTH: auth },
                    fetch,
                    readText: () => '',
                    stdout: () => {},
                    stderr: () => {},
                });
                expect(cleanup).toBe(0);
                await expect(readFile(cli.imagePath)).rejects.toThrow();
            } finally {
                await rm(dirname(cli.imagePath), { recursive: true, force: true });
            }
        } finally {
            await mcp.finish();
            access.dispose();
            broker.stop();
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
            [tool('task_list', async () => 'ok'), askUserTool({} as ToolDeps, { id: 'run' } as Run)],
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
        expect(list.result.tools).toMatchObject([
            { name: 'task_list', description: 'The task_list tool', inputSchema: { type: 'object' } },
            { name: 'ask_user', _meta: { 'anthropic/alwaysLoad': true } },
        ]);
        expect(list.result.tools[0]).not.toHaveProperty('_meta');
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
