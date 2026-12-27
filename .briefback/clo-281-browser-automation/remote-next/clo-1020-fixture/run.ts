import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = process.cwd();
const fixture = import.meta.dir;
const directory = await mkdtemp(path.join(tmpdir(), 'clo1020-observation-'));
async function run(command: string[], env = process.env) {
    const child = Bun.spawn(command, { env, stdio: ['ignore', 'inherit', 'inherit'] });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 90_000);
    const code = await child.exited;
    clearTimeout(timeout);
    if (code !== 0) throw new Error(`${command[0]} exited ${code}`);
}
try {
    for (const [name, file] of Object.entries({
        agent: 'apps/desktop/src/main/browser/browserAgent.ts',
        input: 'packages/lib/src/browserInput.ts',
        observation: 'packages/lib/src/browserObservation.ts', snapshot: 'packages/lib/src/browserObservation.ts',
    })) {
        const built = await Bun.build({
            entrypoints: [path.join(root, file)],
            outdir: directory, naming: `${name}.cjs`, target: 'node', format: 'cjs', external: ['electron'],
        });
        if (!built.success) throw new AggregateError(built.logs, `Could not build ${name}`);
    }
    const views = await Bun.build({
        entrypoints: [path.join(root, 'apps/desktop/scripts/check-browser-views-entry.ts')],
        outdir: directory, naming: 'views.cjs', target: 'node', format: 'cjs', external: ['electron'],
    });
    if (!views.success) throw new AggregateError(views.logs, 'Could not build views');
    for (const name of ['electron.cjs', 'chromium.cjs', 'page.cjs'])
        await copyFile(path.join(fixture, name), path.join(directory, name));
    const binary = (await import('electron')).default as unknown as string;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    await run([binary, path.join(directory, 'electron.cjs'), `--user-data-dir=${directory}/electron-profile`], env);
    // A new, network-isolated container, never the running development devices.
    await run([
        'docker', 'run', '--rm', '--init', '--network', 'none', '--cap-drop', 'ALL', '--cap-add', 'SYS_CHROOT',
        '--security-opt', 'no-new-privileges', '--security-opt',
        `seccomp=${process.env.CLO1020_SECCOMP ?? '/tmp/clo1013-scratch/seccomp/playwright-seccomp.json'}`,
        '--shm-size', '256m', '--mount', `type=bind,src=${directory},dst=/fixture,readonly`,
        '--entrypoint', '/usr/local/bin/node', 'clo1013-bench-chromium:latest', '/fixture/chromium.cjs',
    ]);
} finally {
    await rm(directory, { recursive: true, force: true });
}
