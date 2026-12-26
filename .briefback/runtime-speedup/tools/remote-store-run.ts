/** Bundle current stores, or their source at a baseline revision, without changing the working tree. */
import { execFileSync } from 'node:child_process';
import { unlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const revision = process.argv[2] ?? 'current';
const output = process.argv[3] ?? `/tmp/clo959-remote-${revision}.json`;
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const bundlePath = join(root, '.briefback/runtime-speedup/tools/.remote-store-bundle.mjs');
const changed = /\/packages\/app\/src\/stores\/(RootStore|DaemonSession|ProjectState|ActivityStore)\.ts$/;
const sourceHashes: Record<string, string> = {};
const bundle = await Bun.build({
    entrypoints: [join(root, '.briefback/runtime-speedup/tools/remote-store.tsx')],
    target: 'bun',
    format: 'esm',
    packages: 'external',
    plugins: [
        {
            name: 'benchmark-store-source',
            setup(build) {
                build.onLoad({ filter: changed }, ({ path }) => {
                    const relative = path.slice(root.length + 1);
                    const contents =
                        revision === 'current'
                            ? readFileSync(path, 'utf8')
                            : execFileSync('git', ['show', `${revision}:${relative}`], { encoding: 'utf8' });
                    sourceHashes[relative] = createHash('sha256').update(contents).digest('hex');
                    return { contents, loader: 'ts' };
                });
            },
        },
    ],
});
if (!bundle.success) throw new AggregateError(bundle.logs, 'Benchmark bundle failed');
await Bun.write(bundlePath, bundle.outputs[0]!);
try {
    const child = Bun.spawn(['bun', bundlePath, output], { stdout: 'inherit', stderr: 'inherit' });
    const code = await child.exited;
    if (code !== 0) process.exitCode = code;
    else {
        const result = JSON.parse(readFileSync(output, 'utf8'));
        result.sourceRevision = revision;
        result.sourceHashes = sourceHashes;
        writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
    }
} finally {
    unlinkSync(bundlePath);
}
