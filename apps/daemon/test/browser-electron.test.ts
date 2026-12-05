import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { cleanTempDirs, GateEngine, gateEngines, startHarness, waitFor } from './helpers';

import type { Chat } from '@clowdy/protocol';

afterAll(cleanTempDirs);

const desktop = resolve(import.meta.dir, '../../desktop');
const electron = resolve(desktop, '../../node_modules/.bin/electron');

async function waitForAsync(check: () => Promise<boolean>, label: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
        if (await check()) return;
        await Bun.sleep(20);
    }
    throw new Error(`Timed out waiting for ${label}`);
}

test.skipIf(process.platform !== 'darwin' || !existsSync(electron))(
    'the daemon drives the isolated Electron browser over its authenticated socket',
    async () => {
        const dir = mkdtempSync(join(tmpdir(), 'clowdy-socket-electron-'));
        const engine = new GateEngine();
        const h = await startHarness({}, { engines: gateEngines(engine) });
        const server = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: () =>
                new Response(
                    '<title>Before</title><body style="height:100vh;margin:0" onclick="document.title=\'Clicked\'">Click</body>',
                    {
                        headers: { 'content-type': 'text/html' },
                    }
                ),
        });
        let child: ReturnType<typeof Bun.spawn> | undefined;
        try {
            const build = await Bun.build({
                entrypoints: [join(desktop, 'scripts/check-browser-agent-socket.ts')],
                outdir: dir,
                naming: 'socket.cjs',
                target: 'node',
                format: 'cjs',
                external: ['electron'],
            });
            if (!build.success) throw new Error(`Electron fixture build failed: ${build.logs.join(', ')}`);
            const project = h.openRepo();
            const chat = (h.ok('chat.create', { projectId: project.id }) as { chat: Chat }).chat;
            const runId = (h.ok('chat.send', { chatId: chat.id, text: 'Browser check' }) as { runId: string }).runId;
            await waitFor(() => h.run(runId).status === 'running', 'run');
            const owner = { runId, chatId: chat.id };
            const env: NodeJS.ProcessEnv = {
                ...process.env,
                CLOWDY_CHECK_URL: h.url,
                CLOWDY_CHECK_TOKEN: h.config.token,
                CLOWDY_CHECK_SPACE: project.id,
            };
            delete env.ELECTRON_RUN_AS_NODE;
            child = Bun.spawn([electron, join(dir, 'socket.cjs'), `--user-data-dir=${join(dir, 'profile')}`], {
                env,
                stdout: 'ignore',
                stderr: 'pipe',
            });
            const broker = h.daemon.services.browser;
            await waitForAsync(async () => {
                const error = await broker.open(owner, 'about:blank', AbortSignal.abort()).then(
                    () => '',
                    e => e.message
                );
                return error === 'Browser action was cancelled';
            }, 'Electron browser socket');
            const { leaseId, result } = await broker.open(
                owner,
                `http://127.0.0.1:${server.port}/`,
                new AbortController().signal
            );
            expect(result.title).toBe('Before');
            await Bun.sleep(1800);
            await broker.action(
                owner,
                leaseId,
                { type: 'click', target: { x: 10, y: 10 } },
                new AbortController().signal
            );
            await waitForAsync(async () => {
                const state = await broker.action(
                    owner,
                    leaseId,
                    { type: 'navigate', history: 'forward' },
                    new AbortController().signal
                );
                return state.result.title === 'Clicked';
            }, 'page click');
            broker.closeRun(runId);
            expect(broker.valid(owner, leaseId)).toBe(false);
        } finally {
            child?.kill();
            if (child) await child.exited;
            server.stop(true);
            await h.stop();
            rmSync(dir, { recursive: true, force: true });
        }
    },
    20_000
);
