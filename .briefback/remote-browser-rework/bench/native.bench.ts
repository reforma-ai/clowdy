/**
 * The proxy of a native tab through an enrolled relay. Run with native.sh. The origin runs next to the worker, and
 * the client is Desktop's proxy on Node with a browser's limit of six connections to one host.
 */
import { test } from 'bun:test';

import { relay } from './relay';

const delay = Number(process.env.BENCH_DELAY ?? 25);
const rate = Number(process.env.BENCH_RATE ?? 0);

test(
    'native proxy',
    async () => {
        const module = 'export const value = 1;\n'.repeat(350);
        const large = new Uint8Array(16 * 1024 * 1024).fill(7);
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            idleTimeout: 0,
            fetch: request => new Response(new URL(request.url).pathname === '/large' ? large : module),
        });
        const f = await relay(delay, rate);
        const client = Bun.spawn([process.env.BENCH_NODE!, process.env.BENCH_CLIENT!], {
            stdin: new Blob([
                JSON.stringify({
                    url: f.base,
                    token: f.token,
                    machineId: f.machineId,
                    site: `http://127.0.0.1:${site.port}`,
                }),
            ]),
            stdout: 'pipe',
            stderr: 'inherit',
        });
        const report = await new Response(client.stdout).text();
        console.log(`BENCH ${JSON.stringify({ label: process.env.BENCH_LABEL, roundTripMs: delay * 4, rate, ...JSON.parse(report) })}`);
        await site.stop(true);
        await f.close();
    },
    120_000
);
