/** Bundle current or baseline stores into the real scratch-daemon recovery check without switching the checkout. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const revision = process.argv[2] ?? 'current';
const output = process.argv[3] ?? `/tmp/clo959-remote-live-${revision}.json`;
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const path = join(root, '.briefback/runtime-speedup/tools/.remote-live-bundle.mjs');
const sourceHashes = Object.fromEntries(
    ['RootStore', 'DaemonSession', 'ProjectState', 'ActivityStore'].map(name => {
        const sourcePath = `packages/app/src/stores/${name}.ts`;
        const source =
            revision === 'current'
                ? readFileSync(join(root, sourcePath))
                : execFileSync('git', ['show', `${revision}:${sourcePath}`]);
        return [sourcePath, createHash('sha256').update(source).digest('hex')];
    })
);
const bundle = await Bun.build({
    entrypoints: [join(root, '.briefback/runtime-speedup/tools/remote-live.tsx')],
    target: 'bun',
    format: 'esm',
    packages: 'external',
    plugins:
        revision === 'current'
            ? []
            : [
                  {
                      name: 'baseline-stores',
                      setup(build) {
                          build.onLoad(
                              {
                                  filter: /\/packages\/app\/src\/stores\/(RootStore|DaemonSession|ProjectState|ActivityStore)\.ts$/,
                              },
                              ({ path }) => ({
                                  contents: execFileSync(
                                      'git',
                                      ['show', `${revision}:${path.slice(root.length + 1)}`],
                                      {
                                          encoding: 'utf8',
                                      }
                                  ),
                                  loader: 'ts',
                              })
                          );
                      },
                  },
              ],
});
if (!bundle.success) throw new AggregateError(bundle.logs, 'Live recovery bundle failed');
await Bun.write(path, bundle.outputs[0]!);
try {
    const child = Bun.spawn(['bun', path, output, revision], {
        stdout: 'inherit',
        stderr: 'inherit',
        env: { ...process.env, CLOWDY_SYSTEM_SKILLS_DIR: join(root, 'packages/system-skills') },
    });
    process.exitCode = await child.exited;
    if (process.exitCode === 0) {
        const result = JSON.parse(readFileSync(output, 'utf8'));
        writeFileSync(
            output,
            JSON.stringify(
                {
                    ...result,
                    revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
                    sourceHashes,
                },
                null,
                2
            )
        );
    }
} finally {
    unlinkSync(path);
}
