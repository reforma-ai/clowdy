import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

test('remote browser actions fail before a page is opened', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-browser-remote-'));
    const desktop = resolve(import.meta.dir, '../../desktop');
    let requests = 0;
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
            requests++;
            return new Response('Synthetic page');
        },
    });
    let error = '';
    const engine = new ScriptEngine(async function* (turn) {
        yield { type: 'session', sessionId: 'remote-check' };
        try {
            yield* turn.call('browser_open', { url: `http://127.0.0.1:${server.port}/` });
        } catch (failure) {
            error = String(failure);
        }
        yield { type: 'done', result: 'complete' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
        const bundle = await Bun.build({
            entrypoints: [join(desktop, 'src/main/browser.ts'), join(desktop, 'src/main/browserControl.ts')],
            outdir: dir,
            naming: '[name].cjs',
            target: 'node',
            format: 'cjs',
            external: ['electron'],
        });
        if (!bundle.success) throw new AggregateError(bundle.logs, 'Could not bundle Electron fixture');
        const electron = (await import('electron')).default as unknown as string;
        const { ELECTRON_RUN_AS_NODE: _node, ...env } = process.env;
        child = Bun.spawn([electron, join(desktop, 'scripts/check-browser-agent-main.cjs')], {
            env: {
                ...env,
                CLOWDY_BROWSER_CHECK_DIR: dir,
                CLOWDY_CHECK_DAEMON: h.url,
                CLOWDY_CHECK_TOKEN: h.config.token,
                CLOWDY_CHECK_REMOTE: 'true',
            },
            stdin: 'pipe',
            stdout: 'inherit',
            stderr: 'inherit',
        });
        await waitFor(() => existsSync(join(dir, 'ready')), 'Electron socket connected');
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id }).chat;
        const runId = h.ok('chat.send', { chatId: chat.id, text: 'Open remote page' }).runId as string;
        await waitFor(() => ['succeeded', 'failed'].includes(h.run(runId).status), 'remote action refused');
        expect({ status: h.run(runId).status, error, requests }).toEqual({
            status: 'succeeded',
            error: 'Error: Browser control is unavailable for remote environments',
            requests: 0,
        });
    } finally {
        if (child) {
            if (child.stdin && typeof child.stdin !== 'number') {
                child.stdin.write('quit\n');
                child.stdin.flush();
            }
            const timeout = setTimeout(() => child?.kill('SIGKILL'), 2000);
            await child.exited;
            clearTimeout(timeout);
        }
        await h.stop();
        server.stop(true);
        rmSync(dir, { recursive: true, force: true });
        cleanTempDirs();
    }
}, 45000);
