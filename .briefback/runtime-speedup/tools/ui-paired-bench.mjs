// Interleave identical before/after workloads to reduce machine-load bias. Static builds must be on 5396/5397.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const output = path.resolve(process.argv[2] ?? '/tmp/clowdy-ui-speedup/paired-final');
const port = process.argv[3] ?? '9398';
const duration = process.argv[4] ?? '3000';
const repeats = Number(process.argv[5] ?? 3);
await fs.mkdir(output, { recursive: true });
const result = { setup: null, before: [], after: [] };
for (let pair = 0; pair < repeats; pair++) {
    for (const [variant, server] of [
        ['before', '5396'],
        ['after', '5397'],
    ]) {
        const directory = path.join(output, `${pair}-${variant}`);
        const child = spawn(
            process.execPath,
            [
                path.join(import.meta.dirname, 'ui-stream-bench.mjs'),
                port,
                directory,
                duration,
                '1',
                'idle,working,streaming,switching,typing',
                `http://127.0.0.1:${server}/?fixtures=static&chat=c-1`,
            ],
            { stdio: ['ignore', 'pipe', 'pipe'] }
        );
        let log = '';
        child.stdout.on('data', data => {
            log += data;
        });
        child.stderr.on('data', data => {
            log += data;
        });
        const code = await new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('exit', resolve);
        });
        await fs.writeFile(path.join(output, `${pair}-${variant}.log`), log);
        if (code !== 0) throw new Error(`${variant} pair ${pair} failed (${code}): ${log}`);
        const sample = JSON.parse(await fs.readFile(path.join(directory, 'results.json'), 'utf8'));
        if (result.setup) assert.deepEqual(sample.setup, result.setup);
        else result.setup = sample.setup;
        result[variant].push(...sample.results.map(row => ({ ...row, pair })));
        await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(result, null, 2));
        console.log(`Captured ${variant}, pair ${pair + 1}/${repeats}`);
    }
}
