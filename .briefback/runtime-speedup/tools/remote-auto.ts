/** Scratch store and scripted SSH connections: isolate RemoteService's cross-device scheduling. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { RemoteService } from '../../../apps/desktop/src/main/remote/service';
import { EnvironmentStore } from '../../../apps/desktop/src/main/remote/store';
import { KnownHosts } from '../../../apps/desktop/src/main/remote/trust';
import { sshPaths } from '../../../apps/desktop/src/main/remote/ssh';

import type { RemoteConnection } from '../../../apps/desktop/src/main/remote/connection';
import type { RemoteStatus } from '../../../apps/desktop/src/shared/remote';

const Service = process.env.CLO959_SERVICE_FILE
    ? ((await import(process.env.CLO959_SERVICE_FILE)).RemoteService as typeof RemoteService)
    : RemoteService;
for (const latencyMs of [0, 80, 250]) {
    for (const stallMs of [0, 500]) {
        const trials = [];
        for (let trial = 0; trial < 3; trial++) {
            const folder = await mkdtemp(path.join(tmpdir(), 'clowdy-speedup-auto-'));
            const store = new EnvironmentStore(folder, { platform: 'linux', home: '/home/scratch' });
            await store.load();
            const calls: { host: string; atMs: number }[] = [];
            let started = performance.now();
            let healthyMs = 0;
            const service = new Service({
                store,
                known: new KnownHosts(path.join(folder, 'known_hosts')),
                paths: sshPaths(path.join(folder, 'known_hosts'), 'linux'),
                runner: {
                    run: async () => {
                        throw new Error('No SSH in scheduling benchmark');
                    },
                    start: () => {
                        throw new Error('No SSH');
                    },
                },
                get: async () => ({ kind: 'refused' }),
                freePort: async () => 51000,
                now: Date.now,
                log: () => undefined,
                createConnection: (environment, _deps, listener) => {
                    const connection = {
                        environment,
                        status: { state: 'idle' } as RemoteStatus,
                        address: undefined,
                        start: async () => {
                            calls.push({ host: environment.host, atMs: Math.round(performance.now() - started) });
                            await Bun.sleep(latencyMs + (environment.host === 'slow' ? stallMs : 0));
                            connection.status = { state: 'connected', serverVersion: '1', protocol: 1 };
                            listener.status(connection.status);
                            if (environment.host === 'healthy') healthyMs = Math.round(performance.now() - started);
                            return connection.status;
                        },
                        stop: async () => undefined,
                        dispose: () => undefined,
                    };
                    return connection as unknown as RemoteConnection;
                },
            });
            try {
                await service.save({ host: 'slow' });
                await service.save({ host: 'healthy' });
                started = performance.now();
                await service.connectAuto();
                trials.push({ healthyMs, totalMs: Math.round(performance.now() - started), calls });
            } finally {
                service.dispose();
                await rm(folder, { recursive: true, force: true });
            }
        }
        console.log(JSON.stringify({ latencyMs, stallMs, trials }));
    }
}
