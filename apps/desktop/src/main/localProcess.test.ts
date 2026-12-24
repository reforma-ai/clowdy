import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, test } from 'vitest';

import { parseJsonObject, probeLoopbackJson, sanitizeSpawnEnv, waitForDetachedStart } from './localProcess';

describe('sanitizeSpawnEnv', () => {
    test('strips Electron/Chrome internal variables and undefined values while preserving user env', () => {
        const env = sanitizeSpawnEnv({
            PATH: '/usr/bin',
            HOME: '/Users/dev',
            ELECTRON_RUN_AS_NODE: '1',
            electron_no_attach_console: '1',
            CHROME_DESKTOP: 'clowdy.desktop',
            CHROME_CRASHPAD_PIPE_NAME: '/tmp/crashpad',
            MISSING: undefined,
        });

        expect(env).toEqual({ PATH: '/usr/bin', HOME: '/Users/dev' });
    });

    test('supports additional excluded variable names case-insensitively', () => {
        const env = sanitizeSpawnEnv({ PATH: '/bin', LC_ALL: 'en_US.UTF-8' }, new Set(['LC_ALL']));

        expect(env).toEqual({ PATH: '/bin' });
    });
});

describe('parseJsonObject', () => {
    test('accepts plain objects and rejects non-objects or malformed JSON', () => {
        expect(parseJsonObject('{"ok":true}')).toEqual({ ok: true });
        expect(parseJsonObject(undefined)).toBeUndefined();
        expect(parseJsonObject('[]')).toBeUndefined();
        expect(parseJsonObject('null')).toBeUndefined();
        expect(parseJsonObject('"str"')).toBeUndefined();
        expect(parseJsonObject('{broken')).toBeUndefined();
    });
});

describe('probeLoopbackJson', () => {
    const servers: Server[] = [];

    afterEach(async () => {
        await Promise.all(
            servers.splice(0).map(
                server =>
                    new Promise(resolve => {
                        server.closeAllConnections();
                        server.close(resolve);
                    })
            )
        );
    });

    test('parses valid JSON, enforces status and maxBytes, and supports custom parser', async () => {
        const server = createServer((req, res) => {
            if (req.url === '/ok') {
                res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, id: 'abc' }));
            } else if (req.url === '/huge') {
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({ pad: 'x'.repeat(2048) })
                );
            } else {
                res.writeHead(500).end('{}');
            }
        });
        servers.push(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };

        expect(await probeLoopbackJson({ port, path: '/ok', timeoutMs: 1000 })).toEqual({ ok: true, id: 'abc' });
        expect(
            await probeLoopbackJson({
                port,
                path: '/ok',
                timeoutMs: 1000,
                parse: raw => (raw.ok === true ? String(raw.id) : undefined),
            })
        ).toBe('abc');
        expect(await probeLoopbackJson({ port, path: '/huge', timeoutMs: 1000, maxBytes: 512 })).toBeUndefined();
        expect(await probeLoopbackJson({ port, path: '/err', timeoutMs: 1000 })).toBeUndefined();
    });
});

describe('waitForDetachedStart', () => {
    test('returns ready when check succeeds before timeout and shortens deadline on early exit', async () => {
        let clock = 0;
        let checks = 0;

        const ready = await waitForDetachedStart({
            exited: new Promise(() => undefined),
            check: async () => (++checks >= 3 ? 'started' : undefined),
            now: () => clock,
            sleep: async ms => {
                clock += ms;
            },
            timeoutMs: 5000,
            pollIntervalMs: 100,
            exitGraceMs: 500,
        });
        expect(ready).toEqual({ kind: 'ready', value: 'started' });

        clock = 0;
        const failed = await waitForDetachedStart({
            exited: Promise.resolve({ code: 1 }),
            check: async () => undefined,
            now: () => clock,
            sleep: async ms => {
                clock += ms;
            },
            timeoutMs: 15_000,
            pollIntervalMs: 100,
            exitGraceMs: 500,
        });
        expect(failed).toEqual({ kind: 'failed', exit: { code: 1 } });
        expect(clock).toBeLessThan(2000);
    });
});
