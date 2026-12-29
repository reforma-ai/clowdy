/**
 * The desktop app's tabs on the web, end to end: real BrowserViews, BrowserAgent and DesktopTabs in an isolated
 * Electron, a real daemon enrolled with a real backend, and the real web panel over the relay.
 * Run: bun .briefback/clo-281-browser-automation/research/native-stream-check/run.ts [folder for screenshots]
 */
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const here = import.meta.dir;
const repository = path.resolve(here, '../../../..');
const desktop = path.join(repository, 'apps/desktop');
const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-tabs-check-'));
const env = { ...process.env, CLOWDY_TABS_CHECK_DIR: directory, CLOWDY_VITE_CACHE_DIR: path.join(tmpdir(), 'clowdy-tabs-check-vite') };
delete (env as Record<string, unknown>).ELECTRON_RUN_AS_NODE;
const log = (name: string) => Bun.file(path.join(directory, `${name}.log`));
const appear = async (name: string, child: Bun.Subprocess) => {
    for (let i = 0; i < 600; i++) {
        if (existsSync(path.join(directory, name))) return;
        if (child.exitCode !== null) break;
        await Bun.sleep(100);
    }
    throw new Error(`${name} did not appear`);
};

const relay = Bun.spawn(['bun', 'test', path.join(here, 'relay.test.ts')], {
    cwd: path.join(repository, 'apps/daemon'),
    env,
    stdout: log('relay'),
    stderr: log('relay-errors'),
});
let vite: Bun.Subprocess | undefined;
let failed = true;
try {
    const bundles = ['browser', 'browserAgent', 'desktopTabs'].map(name =>
        Bun.spawn(
            ['bun', 'build', path.join(desktop, `src/main/browser/${name}.ts`), '--outfile', path.join(directory, `${name}.cjs`)]
                .concat(['--target', 'node', '--format', 'cjs', '--external', 'electron']),
            { cwd: desktop, stdout: 'ignore', stderr: 'inherit' }
        ).exited
    );
    if ((await Promise.all(bundles)).some(code => code !== 0)) throw new Error('The app code did not build');
    await appear('connection.json', relay);
    vite = Bun.spawn(['node', path.join(here, 'vite.mjs')], {
        cwd: desktop,
        env: { ...env, NODE_ENV: 'development' },
        stdout: log('vite'),
        stderr: log('vite-errors'),
    });
    await appear('vite.json', vite);
    const electron = createRequire(path.join(desktop, 'package.json'))('electron') as string;
    const app = Bun.spawn([electron, path.join(here, 'app.cjs')], {
        cwd: directory,
        env: { ...env, CLOWDY_TABS_CHECK_VIEWER: path.join(here, 'viewer.tsx') },
        stdout: 'inherit',
        stderr: log('app-errors'),
    });
    const timer = setTimeout(() => app.kill('SIGKILL'), 85_000);
    failed = (await app.exited) !== 0;
    clearTimeout(timer);
} finally {
    await writeFile(path.join(directory, 'stop'), '');
    vite?.kill();
    await relay.exited;
    const out = process.argv[2];
    if (out) {
        await mkdir(out, { recursive: true });
        for (const name of await readdir(directory))
            if (/\.(png|log)$/.test(name)) await cp(path.join(directory, name), path.join(out, name));
    }
    await rm(directory, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
