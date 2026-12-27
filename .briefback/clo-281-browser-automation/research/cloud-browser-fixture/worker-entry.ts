import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROTOCOL_VERSION } from '@clowdy/protocol';

import { pairWithBackend } from '../../../../apps/daemon/src/backend/worker/pair';
import { WorkerStore } from '../../../../apps/daemon/src/backend/worker/store';
import { createWorkerTunnelHandler } from '../../../../apps/daemon/src/backend/worker/tunnel';
import { BackendWorker } from '../../../../apps/daemon/src/backend/worker/worker';

import type { Services } from '../../../../apps/daemon/src/commands';

const stateDir = process.env.STATE_DIR ?? '/state';
const relayUrl = process.env.RELAY_URL ?? 'https://relay.clowdy.test:8443';
const ca = readFileSync(process.env.CA_CERT ?? '/certs/ca.crt', 'utf8');
const workerRole = process.env.WORKER_ROLE ?? 'worker-a';
const replaceMode = process.env.REPLACE_MODE === '1';
const dataDir = process.env.WORKER_DATA_DIR ?? `/tmp/${workerRole}-data`;

const httpPort = Number(process.env.HTTP_PORT ?? '0');
const tlsPort = Number(process.env.TLS_PORT ?? '0');
const marker = process.env.MARKER ?? 'remote-worker';
const workerGen = process.env.WORKER_GEN ?? 'gen-1';

// Deterministic 1 MiB payload to exercise multi-window credit flow control (WINDOW = 256 KiB).
const largePayload = new Uint8Array(1024 * 1024);
for (let i = 0; i < largePayload.length; i++) largePayload[i] = (i * 31 + 17) & 0xff;
const largeSha256 = createHash('sha256').update(largePayload).digest('hex');

const workerFetch = `async path => {
    const response = await fetch(path, { cache: 'no-store' });
    if (!response.ok) throw new Error('Marker route unavailable');
    return response.text();
}`;
const scripts: Record<string, string> = {
    '/subresource.js': `window.subresourceMarker = ${JSON.stringify(marker)};`,
    '/dedicated.js': `onmessage = async e => postMessage(await (${workerFetch})(e.data).catch(() => 'blocked'))`,
    '/shared.js': `onconnect = ({ ports: [port] }) => {
        port.onmessage = async e => port.postMessage(await (${workerFetch})(e.data).catch(() => 'blocked'));
    }`,
};

function startTargetServers() {
    if (!httpPort) return;
    const fetchHandler = (request: Request, server: Bun.Server<undefined>) => {
        const { pathname } = new URL(request.url);
        if (pathname === '/socket' && server.upgrade(request)) return;
        if (pathname === '/proxy-header') {
            return new Response(String(request.headers.has('proxy-authorization')), {
                headers: { 'cache-control': 'no-store', 'content-type': 'text/plain' },
            });
        }
        if (pathname === '/large') {
            return new Response(largePayload, {
                headers: {
                    'cache-control': 'no-store',
                    'content-type': 'application/octet-stream',
                    'x-fixture-sha256': largeSha256,
                },
            });
        }
        if (pathname === '/gen') {
            return new Response(workerGen, { headers: { 'cache-control': 'no-store', 'content-type': 'text/plain' } });
        }
        if (Object.hasOwn(scripts, pathname)) {
            return new Response(scripts[pathname], {
                headers: { 'cache-control': 'no-store', 'content-type': 'application/javascript' },
            });
        }
        if (pathname === '/page') {
            return new Response(
                `<!doctype html><title>${marker}</title><link rel="icon" href="data:,"><script src="/subresource.js"></script><button onclick="this.dataset.clicked = 'yes'">Fixture button</button>`,
                { headers: { 'cache-control': 'no-store', 'content-type': 'text/html' } }
            );
        }
        return new Response(marker, { headers: { 'cache-control': 'no-store', 'content-type': 'text/plain' } });
    };
    const websocket = {
        message(ws: Bun.ServerWebSocket<undefined>, value: string | Buffer) {
            ws.send(`${marker}:${String(value)}`);
        },
    };
    Bun.serve({ hostname: '127.0.0.1', port: httpPort, fetch: fetchHandler, websocket });
    if (tlsPort) {
        Bun.serve({
            hostname: '127.0.0.1',
            port: tlsPort,
            tls: {
                cert: readFileSync('/certs/worker.crt', 'utf8'),
                key: readFileSync('/certs/worker.key', 'utf8'),
            },
            fetch: fetchHandler,
            websocket,
        });
    }
}

async function waitForBootstrap(): Promise<Record<string, string>> {
    const file = join(stateDir, 'relay-bootstrap.json');
    for (let i = 0; i < 400; i++) {
        try {
            return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
        } catch {
            await Bun.sleep(50);
        }
    }
    throw new Error('Timed out waiting for relay-bootstrap.json');
}

mkdirSync(dataDir, { recursive: true });
const workerStore = new WorkerStore(dataDir);

if (!replaceMode) {
    startTargetServers();
    const boot = await waitForBootstrap();
    const pairingCode = workerRole === 'worker-a' ? boot.workerAPairingCode : boot.legacyPairingCode;
    if (!pairingCode) throw new Error(`Missing pairing code for ${workerRole}`);
    const paired = await pairWithBackend(workerStore, {
        url: relayUrl,
        code: pairingCode,
        name: workerRole,
        ca,
    });
    const membership = workerStore.membership(paired.backendId);
    if (!membership) throw new Error('Membership not saved after pairWithBackend');
    writeFileSync(
        join(stateDir, `${workerRole}.json`),
        JSON.stringify(
            {
                backendId: paired.backendId,
                machineId: paired.machine.id,
                workerToken: membership.token,
                largeSha256,
            },
            null,
            2
        ),
        { mode: 0o600 }
    );
}

const httpDispatch = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === '/v1/health') {
        return Response.json({
            ok: true,
            protocol: PROTOCOL_VERSION,
            version: `fixture-${workerRole}-${workerGen}`,
            pid: process.pid,
        });
    }
    return new Response('Not Found', { status: 404 });
};

const tunnelHandler = createWorkerTunnelHandler({} as Services, workerStore, httpDispatch);

const worker = new BackendWorker(workerStore, {
    workspaceFetch: tunnelHandler,
    version: `fixture-${workerRole}-${workerGen}`,
    backoffMs: 200,
    maxBackoffMs: 1000,
});
worker.start();

console.log(`Worker ${workerRole} (${workerGen}${replaceMode ? ', replacement' : ''}) started`);

const shutdown = () => {
    worker.stop();
    workerStore.close();
    process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
