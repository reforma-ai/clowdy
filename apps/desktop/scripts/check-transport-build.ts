/** Isolated output/cache for the main, renderer and existing Electron geometry check. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildMain } from './main-bundle';

const temp = await mkdtemp(join(tmpdir(), 'clowdy-transport-build-'));
const log: { command: string[]; code: number; output: string }[] = [];
let server: ReturnType<typeof Bun.spawn> | undefined;
async function run(command: string[]) {
    const child = Bun.spawn(command, {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, CLOWDY_VITE_CACHE_DIR: join(temp, 'cache') },
    });
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    log.push({ command, code, output: stdout + stderr });
    if (code !== 0) throw new Error(`Command failed: ${command.join(' ')}\n${stdout}\n${stderr}`);
}
try {
    await buildMain(join(temp, 'shell'));
    log.push({ command: ['buildMain', '<temporary>/shell'], code: 0, output: 'Main/preload bundles built' });
    await run(['bunx', 'vite', 'build', '--outDir', join(temp, 'renderer'), '--emptyOutDir']);
    const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
    const port = listener.port!;
    listener.stop(true);
    server = Bun.spawn(['bunx', 'vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
        stdout: 'ignore',
        stderr: 'ignore',
        env: { ...process.env, CLOWDY_VITE_CACHE_DIR: join(temp, 'cache') },
    });
    const url = `http://127.0.0.1:${port}/?fixtures=static&worktrees`;
    for (let i = 0; i < 100; i++) {
        if (
            await fetch(url)
                .then(r => r.ok)
                .catch(() => false)
        )
            break;
        await Bun.sleep(100);
    }
    await run([
        'bun',
        'scripts/screenshot.ts',
        '--url',
        url,
        '--out',
        process.argv[3]!.replace('.png', '-initial.png'),
        '--wait-for',
        'body',
        '--delay',
        '15000',
        '--logs',
    ]);
    await run(['bun', 'scripts/check-worktree-scroll.ts', url, process.argv[3]!]);
} finally {
    server?.kill();
    if (server) await server.exited;
    await writeFile(process.argv[2]!, JSON.stringify({ temporaryOutputsRemoved: true, log }, null, 2));
    await rm(temp, { recursive: true, force: true });
}
