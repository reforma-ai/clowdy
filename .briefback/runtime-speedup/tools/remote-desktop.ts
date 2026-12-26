/** Scratch loopback only: measure the production workspace's direct health and authorization probes. */
import { createServer } from 'node:http';
import { PROTOCOL_VERSION } from '@clowdy/protocol';

import { startLatencyProxy } from '../../../apps/desktop/scripts/transport-baseline-proxy';
import { WorkspaceConnection } from '../../../apps/desktop/src/main/backends/workspaceConnection';

const variants = [{ name: 'current', Connection: WorkspaceConnection }];
if (process.env.CLO959_WORKSPACE_FILE) {
    variants.unshift({
        name: 'baseline',
        Connection: (await import(process.env.CLO959_WORKSPACE_FILE)).WorkspaceConnection,
    });
}

for (const rttMs of [0, 80, 250]) {
    for (const stallMs of [0, 500]) {
        const trials: unknown[] = [];
        for (let trial = 0; trial < 3; trial++) {
            for (const { name, Connection } of variants) {
                const calls: { path: string; atMs: number }[] = [];
                let started = performance.now();
                const server = createServer((req, res) => {
                    calls.push({ path: req.url!, atMs: Math.round(performance.now() - started) });
                    const body =
                        req.url === '/v1/health'
                            ? { ok: true, protocol: PROTOCOL_VERSION, machineId: 'machine', backendId: 'backend' }
                            : { memberships: [{ machineId: 'machine', backendId: 'backend' }] };
                    setTimeout(
                        () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body)),
                        stallMs
                    );
                });
                await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
                const port = (server.address() as { port: number }).port;
                const proxy = await startLatencyProxy(port, { rttMs });
                const connection = new Connection({
                    selection: { connectionId: 'scratch', backendId: 'backend', userId: 'user', machineId: 'machine' },
                    resolve: async () => {
                        throw new Error('Scratch cloud absent');
                    },
                    resolveDirect: () => ({ url: `http://127.0.0.1:${proxy.port}`, token: 'scratch-token' }),
                });
                try {
                    started = performance.now();
                    await connection.start();
                    if (connection.status !== 'connected') throw new Error('Direct scratch device did not connect');
                    trials.push({
                        variant: name,
                        ms: Math.round(performance.now() - started),
                        calls,
                        ...proxy.counters(),
                    });
                } finally {
                    await connection.stop();
                    await proxy.close();
                    server.closeAllConnections();
                    await new Promise<void>(resolve => server.close(() => resolve()));
                }
            }
        }
        console.log(JSON.stringify({ rttMs, stallMs, trials }));
    }
}
