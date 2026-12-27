import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(process.cwd());
const fixtureDir = resolve(repoRoot, '.briefback/clo-281-browser-automation/research/cloud-browser-fixture');
const outDir = process.env.CLO1010_DIR;
if (!outDir) throw new Error('CLO1010_DIR is required');

function replaceOnce(source: string, target: string, replacement: string, label: string): string {
    const first = source.indexOf(target);
    if (first === -1) throw new Error(`Temporary adapter anchor not found: ${label}`);
    if (source.indexOf(target, first + 1) !== -1) throw new Error(`Temporary adapter anchor matched twice: ${label}`);
    return `${source.slice(0, first)}${replacement}${source.slice(first + target.length)}`;
}

const patchedFiles = new Map<string, string>();

// 1. packages/protocol/src/backendWorkspace.ts: add explicit owner-only `browser-tcp` websocket op.
{
    const file = join(repoRoot, 'packages/protocol/src/backendWorkspace.ts');
    let src = readFileSync(file, 'utf8');
    src = replaceOnce(
        src,
        `    defineOp({
        operation: 'terminal-stream',
        method: 'GET',
        transport: 'websocket',
        path: \`/v1/terminals/\${ID_TEXT}/stream\`,
        body: 'bytes',
    }),`,
        `    defineOp({
        operation: 'terminal-stream',
        method: 'GET',
        transport: 'websocket',
        path: \`/v1/terminals/\${ID_TEXT}/stream\`,
        body: 'bytes',
    }),
    defineOp({
        operation: 'browser-tcp',
        method: 'GET',
        transport: 'websocket',
        path: '/v1/browser/stream',
        query: {
            host: value => value.length >= 1 && value.length <= 253 && /^[A-Za-z0-9.:-]+$/.test(value),
            port: value => /^[1-9]\\d{0,4}$/.test(value) && Number(value) <= 65535,
        },
        required: ['host', 'port'],
        ownerOnly: true,
        body: 'bytes',
    }),`,
        'backendWorkspace.ts browser-tcp op'
    );
    patchedFiles.set(file, src);
}

// 2. apps/daemon/src/backend/workspace/socket.ts: allow binary-only bounded TCP frames for `browser-tcp`.
{
    const file = join(repoRoot, 'apps/daemon/src/backend/workspace/socket.ts');
    let src = readFileSync(file, 'utf8');
    src = replaceOnce(
        src,
        `export type TunnelSocketMode = 'terminal' | 'interactive' | 'fs-watch';`,
        `export type TunnelSocketMode = 'terminal' | 'interactive' | 'fs-watch' | 'browser-tcp';`,
        'socket.ts TunnelSocketMode'
    );
    src = replaceOnce(
        src,
        `            if (this.mode === 'fs-watch') throw new Error();`,
        `            if (this.mode === 'fs-watch') throw new Error();
            if (this.mode === 'browser-tcp' && (typeof raw === 'string' || raw.length > 64 * 1024)) throw new Error();`,
        'socket.ts browser-tcp message guard'
    );
    patchedFiles.set(file, src);
}

// 3. apps/daemon/src/backend/http/routes/machines.ts: map `/browser/stream` WS upgrade with explicit subprotocol.
{
    const file = join(repoRoot, 'apps/daemon/src/backend/http/routes/machines.ts');
    let src = readFileSync(file, 'utf8');
    src = replaceOnce(
        src,
        `        } else if (/^projects\\/[^/]+\\/fs\\/watch-socket$/.test(rest)) {
            if (!offeredProtocols.includes(FS_WATCH_SUBPROTOCOL)) throw new BackendError('invalid');
            mode = 'fs-watch';
            subprotocol = FS_WATCH_SUBPROTOCOL;
        } else {`,
        `        } else if (/^projects\\/[^/]+\\/fs\\/watch-socket$/.test(rest)) {
            if (!offeredProtocols.includes(FS_WATCH_SUBPROTOCOL)) throw new BackendError('invalid');
            mode = 'fs-watch';
            subprotocol = FS_WATCH_SUBPROTOCOL;
        } else if (rest === 'browser/stream') {
            if (!offeredProtocols.includes('clowdy.browser.v1')) throw new BackendError('invalid');
            mode = 'browser-tcp';
            subprotocol = 'clowdy.browser.v1';
        } else {`,
        'machines.ts browser/stream upgrade'
    );
    patchedFiles.set(file, src);
}

// 4. apps/daemon/src/backend/worker/tunnel.ts: worker-side strict allowlisted TCP egress bridge.
{
    const file = join(repoRoot, 'apps/daemon/src/backend/worker/tunnel.ts');
    let src = readFileSync(file, 'utf8');
    src = replaceOnce(
        src,
        `import type { Services } from '../../commands';`,
        `import { connect as connectNet } from 'node:net';
import type { Services } from '../../commands';`,
        'tunnel.ts node:net import'
    );
    src = replaceOnce(
        src,
        `        if (route.operation === 'fs-watch-socket') {
            return openFsWatchSocketTunnel(services, actorContext, route.target, init.signal, heartbeatMs);
        }`,
        `        if (route.operation === 'fs-watch-socket') {
            return openFsWatchSocketTunnel(services, actorContext, route.target, init.signal, heartbeatMs);
        }

        if (route.operation === 'browser-tcp') {
            if (!(body instanceof ReadableStream)) {
                return failure('invalid', 'Browser stream input required');
            }
            return openBrowserTcpTunnel(route.target, body, init.signal);
        }`,
        'tunnel.ts browser-tcp dispatch'
    );
    src += `

const BROWSER_TCP_CHUNK = 32 * 1024;
const BROWSER_TCP_HIGH_WATER = 256 * 1024;

function allowedBrowserTargets(): Set<string> {
    const raw = process.env.CLOWDY_1010_ALLOW_TARGETS ?? '';
    return new Set(
        raw
            .split(',')
            .map(entry => entry.trim().toLowerCase())
            .filter(Boolean)
    );
}

async function openBrowserTcpTunnel(
    target: string,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal
): Promise<Response> {
    const url = new URL(\`http://127.0.0.1\${target}\`);
    const host = (url.searchParams.get('host') ?? '').trim();
    const port = Number(url.searchParams.get('port'));
    const key = \`\${host.toLowerCase()}:\${port}\`;
    const allowed = allowedBrowserTargets();
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !allowed.has(key)) {
        return failure('unauthorized', 'Destination is not in the disposable fixture allowlist', undefined, undefined, 403);
    }

    const socket = await new Promise<ReturnType<typeof connectNet> | null>(resolve => {
        if (signal.aborted) return resolve(null);
        const s = connectNet({ host, port });
        let settled = false;
        const done = (result: ReturnType<typeof connectNet> | null) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            s.off('connect', onConnect);
            s.off('error', onError);
            resolve(result);
        };
        const onAbort = () => {
            s.destroy();
            done(null);
        };
        const onConnect = () => done(s);
        const onError = () => {
            s.destroy();
            done(null);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        s.once('connect', onConnect);
        s.once('error', onError);
    });

    if (!socket) {
        return failure('unavailable', 'Could not open target TCP stream', undefined, undefined, 502);
    }

    socket.setNoDelay(true);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    const stopInput = new AbortController();

    const closeAll = () => {
        if (closed) return;
        closed = true;
        stopInput.abort();
        if (!socket.destroyed) socket.destroy();
        try {
            controller.close();
        } catch {
            // Stream may already be closed.
        }
    };

    const output = new ReadableStream<Uint8Array>(
        {
            start: c => {
                controller = c;
            },
            pull: () => {
                if (!closed && !socket.destroyed) socket.resume();
            },
            cancel: () => {
                closeAll();
            },
        },
        { highWaterMark: BROWSER_TCP_HIGH_WATER, size: chunk => chunk?.length ?? 0 }
    );

    socket.on('data', (chunk: Buffer) => {
        if (closed) return;
        for (let at = 0; at < chunk.length; at += BROWSER_TCP_CHUNK) {
            const slice = chunk.subarray(at, Math.min(chunk.length, at + BROWSER_TCP_CHUNK));
            controller.enqueue(tunnelFrame(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength)));
        }
        if ((controller.desiredSize ?? 0) <= 0) socket.pause();
    });
    socket.once('end', () => closeAll());
    socket.once('error', () => closeAll());
    socket.once('close', () => closeAll());

    const onAbort = () => closeAll();
    signal.addEventListener('abort', onAbort, { once: true });

    void (async () => {
        try {
            for await (const frame of tunnelFrames(input, 64 * 1024, stopInput.signal)) {
                if (closed || signal.aborted || socket.destroyed) break;
                if (typeof frame === 'string') break;
                const ok = socket.write(frame);
                if (!ok && !socket.destroyed && !closed) {
                    await new Promise<void>(resolve => {
                        const finish = () => {
                            socket.off('drain', finish);
                            socket.off('close', finish);
                            socket.off('error', finish);
                            stopInput.signal.removeEventListener('abort', finish);
                            resolve();
                        };
                        socket.once('drain', finish);
                        socket.once('close', finish);
                        socket.once('error', finish);
                        stopInput.signal.addEventListener('abort', finish, { once: true });
                    });
                }
            }
        } catch {
            // Client closed or invalid frame.
        } finally {
            signal.removeEventListener('abort', onAbort);
            if (!socket.destroyed) socket.end();
        }
    })();

    return new Response(output);
}
`;
    patchedFiles.set(file, src);
}

const adapterPlugin: Bun.BunPlugin = {
    name: 'clo1010-temporary-adapter',
    setup(build) {
        build.onLoad({ filter: /\.ts$/ }, args => {
            const patched = patchedFiles.get(args.path);
            if (patched === undefined) return undefined;
            return { contents: patched, loader: 'ts' };
        });
    },
};

async function buildBundle(options: Parameters<typeof Bun.build>[0], label: string) {
    const result = await Bun.build(options);
    if (!result.success) {
        console.error(`Build failed for ${label}:`, result.logs);
        process.exit(1);
    }
}

await buildBundle(
    {
        entrypoints: [join(fixtureDir, 'relay-entry.ts')],
        outdir: outDir,
        naming: 'relay.js',
        target: 'bun',
        plugins: [adapterPlugin],
    },
    'relay (adapted)'
);

await buildBundle(
    {
        entrypoints: [join(fixtureDir, 'worker-entry.ts')],
        outdir: outDir,
        naming: 'worker.js',
        target: 'bun',
        plugins: [adapterPlugin],
    },
    'worker (adapted)'
);

// Build legacy worker with ZERO adapter patches to verify capability negotiation against unmodified production code.
await buildBundle(
    {
        entrypoints: [join(fixtureDir, 'worker-entry.ts')],
        outdir: outDir,
        naming: 'worker-legacy.js',
        target: 'bun',
    },
    'worker-legacy (unmodified production)'
);

await buildBundle(
    {
        entrypoints: [join(fixtureDir, 'egress-entry.ts')],
        outdir: outDir,
        naming: 'egress.js',
        target: 'bun',
    },
    'egress'
);

await buildBundle(
    {
        entrypoints: [join(fixtureDir, 'desktop-entry.ts')],
        outdir: outDir,
        naming: 'desktop.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    },
    'desktop (unchanged browserProxy + browserSession + cloud connector)'
);

await buildBundle(
    {
        entrypoints: [join(repoRoot, 'apps/desktop/scripts/check-browser-views-entry.ts')],
        outdir: outDir,
        naming: 'views.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    },
    'views (unchanged BrowserViews + disableSpeculativeDns)'
);

console.log('Built CLO-1010 disposable fixture bundles cleanly');
