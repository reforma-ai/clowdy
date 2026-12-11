/** Real disposable daemon targets through the CLO-745 shaper; no app or live data. */
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

import { cleanTempDirs, startHarness } from '../../daemon/test/helpers';
import { HttpTransport } from '../src/renderer/daemon/httpTransport';
import { summarize } from './transport-baseline-lib';
import { startLatencyProxy } from './transport-baseline-proxy';

const targets = await Promise.all([startHarness(), startHarness()]);
const proxies = await Promise.all(
    targets.map(h => startLatencyProxy(Number(new URL(h.url).port), { rttMs: 100 }, 745))
);
const transports = targets.map(
    (h, i) => new HttpTransport({ url: `http://127.0.0.1:${proxies[i]!.port}`, token: h.config.token })
);
const results: unknown[] = [];
const snapshots: unknown[] = [];
try {
    for (const [index, transport] of transports.entries()) {
        const durations: number[] = [];
        const expected = await (
            await fetch(`${targets[index]!.url}/v1/snapshot`, {
                headers: { authorization: `Bearer ${targets[index]!.config.token}` },
            })
        ).json();
        snapshots.push(expected);
        for (let sample = 0; sample < 9; sample++) {
            const at = performance.now();
            const snapshot = await transport.getRootSnapshot();
            if (JSON.stringify(snapshot) !== JSON.stringify(expected)) throw new Error('Snapshot differs from HTTP');
            durations.push(performance.now() - at);
        }
        results.push({ target: index, snapshot: summarize(durations), link: proxies[index]!.counters() });
    }
    const before = performance.now();
    proxies[0]!.dropAll();
    await Bun.sleep(50);
    const independent = await transports[1]!.getRootSnapshot();
    const recovered = await transports[0]!.getRootSnapshot();
    if (
        JSON.stringify(independent) !== JSON.stringify(snapshots[1]) ||
        JSON.stringify(recovered) !== JSON.stringify(snapshots[0])
    )
        throw new Error('Recovered or independent target differs from HTTP');
    results.push({ reconnectAndIndependentTargetMs: performance.now() - before });
    await writeFile(
        process.argv[2]!,
        JSON.stringify(
            {
                revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
                platform: `${process.platform} ${process.arch}`,
                seed: 745,
                path: 'real daemon harness; empty disposable stores; native Bun WebSocket; production HttpTransport',
                results,
            },
            null,
            2
        )
    );
} finally {
    for (const transport of transports) transport.close();
    await Promise.all(proxies.map(proxy => proxy.close()));
    await Promise.all(targets.map(target => target.stop()));
    cleanTempDirs();
}
