/**
 * Runs Vitest on Node.js, the runtime the tests are written for, with the arguments it was given.
 *
 *   bun ../../scripts/vitest.ts run [files] [flags]
 *
 * A package's `test` script calls this instead of `vitest`. Bun puts a `node` of its own first on the search path of a
 * script it runs when the parent process came from Bun (an agent started with `bunx`, for one), and the `#!/usr/bin/env
 * node` of the `vitest` command then starts Bun instead. Some tests depend on Node's streams and on the order of its
 * promise jobs, and fail under Bun only. This finds the first `node` on the path that is not Bun's and starts the
 * Vitest of the package with it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const NAMES = process.platform === 'win32' ? ['node.exe'] : ['node'];

/** Bun's stand-in: a link to the `bun` binary in a folder named `bun-node-<hash>`. */
function isBun(file: string): boolean {
    if (path.basename(path.dirname(file)).startsWith('bun-node-')) return true;

    try {
        const real = path.basename(realpathSync(file)).toLowerCase();

        return real === 'bun' || real === 'bun.exe';
    } catch {
        return true;
    }
}

function realNode(): string | undefined {
    for (const folder of (process.env.PATH ?? '').split(path.delimiter)) {
        if (!folder) continue;

        for (const name of NAMES) {
            const file = path.join(folder, name);

            if (existsSync(file) && !isBun(file)) return file;
        }
    }

    return undefined;
}

const node = realNode();

if (!node) {
    console.error('Vitest needs Node.js, and there is no node on the PATH other than the one of Bun');
    process.exit(1);
}

const manifest = createRequire(path.join(process.cwd(), 'package.json')).resolve('vitest/package.json');
const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { vitest: string } };
const result = spawnSync(node, [path.join(path.dirname(manifest), bin.vitest), ...process.argv.slice(2)], {
    stdio: 'inherit',
});

if (result.error) throw result.error;

process.exit(result.status ?? 1);
