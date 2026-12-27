import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { workerStoreFor } from '../src/backend/client';
import { RemoteBrowserControllerRegistry } from '../src/backend/worker/remoteBrowserControl';
import { getProject } from '../src/db/projects';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, latch, ScriptEngine, scriptEngines, waitFor } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

test.each(['open', 'attach', 'revoke', 'handoff'])('ordinary Cloud tool %s over the real Cloud proxy in stock Electron then refuses after disconnect', async intent => {
    const attachSelected = intent === 'attach' || intent === 'handoff';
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
    const handed = Promise.withResolvers<{ ok: boolean; message: string }>();
    const takeOver = latch();
    const engine = new ScriptEngine(async function* (turn) {
        yield { type: 'session', sessionId: 'clo1034-electron' };
        if (!(await turn.hold(start))) return;
        try {
            const message = String(yield* turn.call('computer_js', {
                title: 'Read Cloud fixture',
                code: (attachSelected ? 'await tab.attachSelected()' : 'await tab.goto(' + JSON.stringify(site.url.href) + ')') +
                    '; return await tab.getAXState({full:true});',
            }));
            opened.resolve({ ok: true, message });
        } catch (error) {
            opened.resolve({ ok: false, message: String(error) });
        }
        if (intent === 'handoff') {
            if (!(await turn.hold(takeOver))) return;
            try {
                const message = String(yield* turn.call('computer_js', {
                    title: 'Hand the tab back',
                    code: 'await tab.requestUserTakeover("user_requested")',
                }));
                handed.resolve({ ok: true, message });
            } catch (error) {
                handed.resolve({ ok: false, message: String(error) });
            }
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

    const f = await fixture({ engines: scriptEngines(engine), enableRemoteBrowserControl: true, enableHostedBrowserTargets: false });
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
    const { chat } = await command<{chat: {id: string}}>('chat.create', { projectId, engine: 'fake' });

    const main = resolve(import.meta.dir, '../../desktop/src/main');
    const entry = join(temp, 'entry.ts');
    const modules = {
        BrowserViews: 'browser/browser.ts',
        DeviceBrowsers: 'browser/deviceBrowsers.ts',
        DeviceBrowserAgent: 'browser/deviceBrowserAgent.ts',
        RemoteBrowserControllers: 'browser/remoteBrowserControllers.ts',
        openDeviceBrowserProfile: 'browser/deviceBrowserProfile.ts',
        openCloudBrowserProxy: 'remote/browserCloudProxy.ts',
        CloudBrowserControlClient: 'remote/browserControlCloud.ts',
    };
    await writeFile(entry, Object.entries(modules).map(([name, file]) =>
        'export { ' + name + ' } from ' + JSON.stringify(join(main, file)) + ';'
    ).join('\n'));
    const build = await Bun.build({
        entrypoints: [entry], outdir: temp, naming: 'fixture.cjs', target: 'node', format: 'cjs', external: ['electron'],
    });
    if (!build.success) throw new AggregateError(build.logs);
    const binary = resolve(import.meta.dir, '../../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
    const mainFixture = resolve(import.meta.dir, '../../desktop/scripts/clo1034-cloud-main.local.cjs');
    const conf = {
        temp, daemonId: 'enrolled:fixture:' + f.machine.id, projectId, place: { folderId }, chatId: chat.id,
        url: f.url, token: f.client.token, machineId: f.machine.id, siteUrl: site.url.href, attachSelected,
    };

    let registry: RemoteBrowserControllerRegistry | undefined;
    const bind = RemoteBrowserControllerRegistry.prototype.bind;
    const binding = spyOn(RemoteBrowserControllerRegistry.prototype, 'bind').mockImplementation(function (
        this: RemoteBrowserControllerRegistry, ...args
    ) {
        registry = this;
        return bind.apply(this, args);
    });
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    const child = Bun.spawn([binary, mainFixture], {
        env: { ...env, CLO1034_CONFIG: JSON.stringify(conf) },
        stdin: 'pipe', stdout: 'ignore', stderr: 'inherit',
    });
    cleanup.push(async () => {
        child.kill();
        await child.exited;
    });
    try {
        await waitFor(
            () => registry?.listScopes().some(scope => !!registry?.get(scope)?.hello) === true,
            'real Electron controller completed hello'
        );
    } finally {
        binding.mockRestore();
    }
    const { runId } = await command<{ runId: string }>('chat.send', { chatId: chat.id, text: 'Read the fixture in Electron' });
    const execution = f.h.daemon.services.hostedExecutions!.read({ runId, chatId: chat.id });
    expect(execution?.routedController).toBeDefined();
    start.release();
    const result = await opened.promise;
    expect(result).toMatchObject({ ok: true, message: expect.stringContaining(attachSelected ? 'Existing Electron tab 936' : 'Actual Electron tab 936') });
    expect(seen).toBeGreaterThan(0);
    expect(approvals).toContain(site.url.origin);
    if (intent === 'handoff') {
        takeOver.release();
        expect(await handed.promise).toMatchObject({ ok: true, message: expect.stringContaining('Handed off to the user') });
    }
    if (intent === 'revoke') {
        const response = await f.call(f.client.token, '/v1/session/revoke', 'POST');
        expect(response.status).toBe(200);
    } else child.stdin.write('disconnect\n');
    await waitFor(() => execution!.lifetime.aborted, 'controller loss reached daemon');
    disconnected.release();
    expect(await ended.promise).toContain('Browser admission is unavailable');
    child.stdin.write('quit\n');
    expect(await child.exited).toBe(0);
}, 40000);
