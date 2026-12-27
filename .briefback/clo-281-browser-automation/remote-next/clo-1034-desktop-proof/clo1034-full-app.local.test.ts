import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { HttpTransport } from '../../../packages/app/src/daemon/httpTransport';
import { workerStoreFor } from '../src/backend/client';
import { RemoteBrowserControllerRegistry } from '../src/backend/worker/remoteBrowserControl';
import { getProject } from '../src/db/projects';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, latch, ScriptEngine, scriptEngines, waitFor } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

test('isolated Desktop launch uses its real preload, workspace and controller', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'clo1034-electron-run-'));
    cleanup.push(() => rm(temp, { recursive: true, force: true }));
    let seen = 0;
    const site = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
            seen++;
            return new Response('<!doctype html><title>Cloud fixture</title><h1>Actual Electron tab 936</h1>', {
                headers: { 'content-type': 'text/html; charset=utf-8' },
            });
        },
    });
    cleanup.push(() => site.stop(true));
    const start = latch();
    const disconnected = latch();
    const opened = Promise.withResolvers<{ ok: boolean; message: string }>();
    const ended = Promise.withResolvers<string>();
    const engine = new ScriptEngine(async function* (turn) {
        yield { type: 'session', sessionId: 'clo1034-electron' };
        if (!(await turn.hold(start))) return;
        try {
            const message = String(
                yield* turn.call('computer_js', {
                    title: 'Read Cloud fixture',
                    code: `await tab.goto(${JSON.stringify(site.url.href)}); return await tab.getAXState({full:true});`,
                })
            );
            opened.resolve({ ok: true, message });
        } catch (error) {
            opened.resolve({ ok: false, message: String(error) });
        }
        if (!(await turn.hold(disconnected))) return;
        try {
            yield* turn.call('computer_js', { title: 'Read after loss', code: 'await tab.getAXState()' });
            ended.resolve('unexpected success');
        } catch (error) {
            ended.resolve(String(error));
        }
        yield { type: 'done', result: 'finished' };
    });

    const f = await fixture({
        engines: scriptEngines(engine),
        enableRemoteBrowserControl: true,
        enableHostedBrowserTargets: false,
    });
    const { id: projectId } = f.h.openRepo('clo1034-electron');
    const folderId = getProject(f.h.store.db, projectId)!.folders[0]!.id;
    workerStoreFor(f.h.config.dataDir).link(projectId, f.backendId, f.space.id);
    const approvals: string[] = [];
    const approve = spyOn(f.h.daemon.services.runs, 'approveSite').mockImplementation(async (_run, origin) => {
        approvals.push(origin);
        return origin === site.url.origin;
    });
    cleanup.push(() => approve.mockRestore());
    const command = async <T>(type: string, fields: object): Promise<T> => {
        const response = await f.remote(f.client.token, 'commands', 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type, requestId: crypto.randomUUID(), ...fields }),
        });
        const reply = (await response.json()) as { ok: boolean; data: T };
        expect(reply.ok).toBe(true);
        return reply.data;
    };
    const { chat } = await command<{ chat: { id: string } }>('chat.create', { projectId, engine: 'fake' });

    const desktop = resolve(import.meta.dir, '../../desktop');
    const binary = resolve(import.meta.dir, '../../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
    const connectionId = 'bk_0000000000010340';
    const secrets = join(temp, 'backends', 'secrets');
    await mkdir(secrets, { recursive: true, mode: 0o700 });
    await writeFile(join(secrets, connectionId + '.secret'), f.client.token, { mode: 0o600 });
    await writeFile(
        join(temp, 'backends', 'connections.json'),
        JSON.stringify({
            version: 1,
            connections: [
                {
                    id: connectionId,
                    name: 'Isolated test relay',
                    url: f.url,
                    ca: null,
                    backendId: f.backendId,
                    userId: f.user.id,
                },
            ],
        }),
        { mode: 0o600 }
    );
    const conf = {
        profile: temp,
        selection: { connectionId, machineId: f.machine.id },
        panel: {
            daemonId: 'enrolled:' + connectionId + ':' + f.machine.id,
            projectId,
            place: { folderId },
            chatId: chat.id,
        },
    };

    let registry: RemoteBrowserControllerRegistry | undefined;
    const bind = RemoteBrowserControllerRegistry.prototype.bind;
    const binding = spyOn(RemoteBrowserControllerRegistry.prototype, 'bind').mockImplementation(function (
        this: RemoteBrowserControllerRegistry,
        ...args
    ) {
        registry = this;
        return bind.apply(this, args);
    });
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    const child = Bun.spawn([binary, desktop, '--user-data-dir=' + temp], {
        env: {
            ...env,
            CLOWDY_PROFILE: 'dev',
            CLOWDY_DATA_DIR: f.h.config.dataDir,
            CLOWDY_BACKEND_DATA_DIR: join(temp, 'unused-legacy'),
            CLOWDY_CLOUD_URL: f.url,
            CLOWDY_RENDERER_DIR: join(desktop, 'src', 'renderer', 'dist', 'renderer'),
            CLOWDY_BUN: process.execPath,
            CLOWDY_DAEMON_ENTRY: resolve(import.meta.dir, '../src/main.ts'),
            CLO1034_BOOT_CONFIG: JSON.stringify(conf),
        },
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'inherit',
    });
    cleanup.push(async () => {
        child.kill();
        await child.exited;
    });
    try {
        await waitFor(
            async () => {
                const fault = Bun.file(join(temp, 'fixture-error.txt'));
                if (await fault.exists()) throw new Error(await fault.text());
                return registry?.listScopes().some(scope => !!registry?.get(scope)?.hello) === true;
            },
            'real Electron controller completed hello',
            20_000
        );
    } finally {
        binding.mockRestore();
    }
    const bindingPath = join(temp, 'fixture-workspace.json');
    const serialized = await waitFor(
        () => readFile(bindingPath, 'utf8').catch(() => undefined),
        'normal Desktop IPC established workspace'
    );
    const workspace = JSON.parse(serialized) as { url: string; token: string; workspaceTurnPinning?: true };
    if (typeof workspace.url !== 'string' || typeof workspace.token !== 'string')
        throw new Error('Desktop IPC did not return its local workspace address');
    expect(workspace.workspaceTurnPinning).toBe(true);
    const launched = new HttpTransport({
        url: workspace.url,
        token: workspace.token,
        isLocal: false,
        workspaceTurnPinning: workspace.workspaceTurnPinning,
    });
    cleanup.push(() => launched.close());
    const resultOfLaunch = await launched
        .command({
            type: 'chat.send',
            chatId: chat.id,
            text: 'Open the fixture from Desktop',
        })
        .catch(fault => {
            throw new Error('The workspace command failed', { cause: fault });
        });
    expect(resultOfLaunch.ok).toBe(true);
    if (!resultOfLaunch.ok) throw new Error(resultOfLaunch.error.message);
    const { runId } = resultOfLaunch.data as { runId: string };
    const execution = f.h.daemon.services.hostedExecutions!.read({ runId, chatId: chat.id });
    expect(execution?.routedController).toBeDefined();
    start.release();
    const result = await opened.promise;
    expect(result).toMatchObject({ ok: true, message: expect.stringContaining('Actual Electron tab 936') });
    expect(seen).toBeGreaterThan(0);
    expect(approvals).toContain(site.url.origin);
    const revoked = await f.call(f.client.token, '/v1/session/revoke', 'POST');
    expect(revoked.status).toBe(200);
    await waitFor(() => execution!.lifetime.aborted, 'controller loss reached daemon');
    disconnected.release();
    expect(await ended.promise).toContain('Browser admission is unavailable');
    child.stdin.write('quit\n');
    expect(await child.exited).toBe(0);
}, 40000);
