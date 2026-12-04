import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ROUTES } from '@clowdy/protocol';

import { resultImage } from '../src/engine/tool-result';
import { browserTools } from '../src/runs/browser-tools';
import { cleanTempDirs, latch, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { StreamItem } from '@clowdy/protocol';

function send(child: ReturnType<typeof Bun.spawn>, text: string): void {
    if (!child.stdin || typeof child.stdin === 'number') throw new Error('Missing Electron fixture input');
    child.stdin.write(text);
    child.stdin.flush();
}

/** Exercises the native browser over the real daemon socket, not a simulated desktop. */
test('an agent controls a visible form and loses the tab on user takeover', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-browser-agent-'));
    const desktop = resolve(import.meta.dir, '../../desktop');
    const slowPage = latch();
    let slowRequested = false;
    let slowFinished = false;
    let coveredRequests = 0;
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
            const url = new URL(request.url);
            if (url.pathname === '/covered') coveredRequests++;
            if (url.pathname === '/slow') {
                slowRequested = true;
                await slowPage.wait();
                slowFinished = true;
                return new Response('<h1>Delayed page</h1>', { headers: { 'content-type': 'text/html' } });
            }
            if (url.pathname === '/done')
                return new Response(
                    `<style>html,body{background:rgb(37,37,37);color:white}</style><h1>Submitted ${url.searchParams.get('name')}</h1>`,
                    {
                        headers: { 'content-type': 'text/html' },
                    }
                );
            return new Response(
                `<!doctype html><title>Synthetic form</title><form action="/done"><input name="name" style="position:absolute;left:20px;top:20px;width:200px;height:32px"><button style="position:absolute;left:20px;top:80px;width:120px;height:32px">Submit</button></form>`,
                { headers: { 'content-type': 'text/html' } }
            );
        },
    });
    const proceed = latch();
    const hiddenCheck = latch();
    const coveredCheck = latch();
    let leaseId = '';
    let capture = '';
    let screenshotUrl = '';
    let ready = false;
    let takeoverRefused = false;
    let pendingRefused = false;
    let foreignRefused = false;
    let hiddenRefused = false;
    let coveredRefused = false;
    let coveredOpenRefused = false;
    let coveredCaptureRefused = false;
    let minimizedCaptureRefused = false;
    let step = 'open';
    const engine = new ScriptEngine(async function* (turn) {
        yield { type: 'session', sessionId: `browser-check-session-${turn.number}` };
        if (turn.options.prompt.includes('Unauthorized attempt')) {
            try {
                yield* turn.call('browser_inspect', { leaseId });
            } catch {
                foreignRefused = true;
            }
            yield { type: 'done', result: 'complete' };
            return;
        }
        const opened = yield* turn.call('browser_open', { url: `http://127.0.0.1:${server.port}/` });
        leaseId = opened.leaseId;
        step = 'click input';
        yield* turn.call('browser_click', { leaseId, x: 50, y: 35 });
        step = 'type';
        yield* turn.call('browser_type', { leaseId, text: 'Synthetic User' });
        step = 'key';
        yield* turn.call('browser_key', { leaseId, key: 'ArrowLeft' });
        step = 'submit';
        yield* turn.call('browser_click', { leaseId, x: 50, y: 95 });
        await Bun.sleep(300);
        step = 'inspect';
        const inspected = yield* turn.call('browser_inspect', { leaseId });
        if (!inspected.text.includes('Submitted Synthetic User')) throw new Error('Form was not submitted');
        step = 'screenshot';
        const screenshot = yield* turn.call('browser_screenshot', { leaseId });
        screenshotUrl = screenshot.url;
        capture = resultImage(screenshot)?.data ?? '';
        ready = true;
        if (!(await turn.hold(coveredCheck))) return;
        try {
            yield* turn.call('browser_click', { leaseId, x: 50, y: 35 });
        } catch {
            coveredRefused = true;
        }
        try {
            yield* turn.call('browser_open', { url: `http://127.0.0.1:${server.port}/covered` });
        } catch {
            coveredOpenRefused = true;
        }
        try {
            yield* turn.call('browser_screenshot', { leaseId });
        } catch {
            coveredCaptureRefused = true;
        }
        if (!(await turn.hold(hiddenCheck))) return;
        try {
            yield* turn.call('browser_click', { leaseId, x: 50, y: 35 });
        } catch {
            hiddenRefused = true;
        }
        try {
            yield* turn.call('browser_screenshot', { leaseId });
        } catch {
            minimizedCaptureRefused = true;
        }
        if (!(await turn.hold(proceed))) return;
        try {
            yield* turn.call('browser_inspect', { leaseId });
        } catch {
            takeoverRefused = true;
        }
        try {
            yield* turn.call('browser_open', { url: `http://127.0.0.1:${server.port}/slow` });
        } catch {
            pendingRefused = true;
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
            },
            stdin: 'pipe',
            stdout: 'inherit',
            stderr: 'inherit',
        });
        await waitFor(() => existsSync(join(dir, 'ready')), 'Electron socket connected', 15000);
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id }).chat;
        const runId = h.ok('chat.send', { chatId: chat.id, text: 'Complete the synthetic form' }).runId as string;
        await waitFor(() => ready || h.run(runId).status === 'failed', 'browser form and capture');
        if (!ready) throw new Error(`Browser form failed at ${step}: ${h.run(runId).error}`);
        expect(h.run(runId).status).not.toBe('failed');
        expect(capture).not.toBe('');
        writeFileSync(join(dir, 'capture.png'), Buffer.from(capture, 'base64'));
        send(child, 'verify-image\n');
        await waitFor(() => existsSync(join(dir, 'image-pixel.json')), 'capture pixel');
        expect(JSON.parse(readFileSync(join(dir, 'image-pixel.json'), 'utf8'))).toEqual({
            pixel: [37, 37, 37, 255],
            visibility: 'visible',
            pageVisibility: 'visible',
        });
        send(child, 'cover\n');
        await waitFor(() => existsSync(join(dir, 'covered')), 'window covered');
        expect(JSON.parse(readFileSync(join(dir, 'covered'), 'utf8'))).toEqual({
            native: 'hidden',
            page: 'hidden',
            host: 'hidden',
            windowVisible: true,
        });
        coveredCheck.release();
        await waitFor(
            () => coveredRefused && coveredOpenRefused && coveredCaptureRefused,
            'covered browser actions refused'
        );
        expect(coveredRequests).toBe(0);
        send(child, 'uncover\n');
        await waitFor(() => existsSync(join(dir, 'uncovered')), 'window uncovered');
        expect(readFileSync(join(dir, 'uncovered'), 'utf8')).toBe('visible');
        expect(screenshotUrl).toContain('/done?name=Synthetic');
        const items = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
        const screenshot = items.find(
            item => item.body.kind === 'tool' && item.body.name === 'browser_screenshot' && item.body.images?.length
        );
        if (!screenshot || screenshot.body.kind !== 'tool' || !screenshot.body.images?.[0])
            throw new Error('No stored browser screenshot');
        const image = await h.fetch(ROUTES.toolImage(runId, screenshot.id, screenshot.body.images[0].id));
        expect(Buffer.from(await image.arrayBuffer()).toString('base64')).toBe(capture);
        expect(screenshot.body.toolCallId).not.toStartWith('script-call-');
        const click = browserTools(h.daemon.services.browser, h.run(runId)).find(tool => tool.name === 'browser_click');
        if (!click) throw new Error('Browser click tool is unavailable');
        await expect(click.execute({ leaseId, x: 800, y: 0 }, new AbortController().signal)).rejects.toThrow(
            'outside the viewport'
        );
        const other = h.ok('chat.create', { projectId: project.id }).chat;
        const otherRun = h.ok('chat.send', { chatId: other.id, text: 'Unauthorized attempt' }).runId as string;
        await waitFor(() => ['succeeded', 'failed'].includes(h.run(otherRun).status), 'other chat attempt');
        expect(foreignRefused).toBe(true);
        expect((await h.fetch(ROUTES.toolImage(otherRun, screenshot.id, screenshot.body.images[0].id))).status).toBe(
            404
        );
        send(child, 'minimize\n');
        await waitFor(() => existsSync(join(dir, 'hidden')), 'window hidden');
        hiddenCheck.release();
        await waitFor(() => hiddenRefused && minimizedCaptureRefused, 'minimized browser actions refused');
        send(child, 'show\n');
        await waitFor(() => existsSync(join(dir, 'shown')), 'window shown');
        expect(readFileSync(join(dir, 'shown'), 'utf8')).toBe('visible');
        send(child, 'takeover\n');
        await waitFor(
            () =>
                existsSync(join(dir, 'taken-over')) &&
                !h.daemon.services.browser.valid({ runId, chatId: chat.id }, leaseId),
            'takeover'
        );
        proceed.release();
        await waitFor(() => slowRequested, 'pending page navigation');
        send(child, 'takeover\n');
        await waitFor(() => pendingRefused, 'pending navigation refused after takeover');
        slowPage.release();
        await waitFor(() => slowFinished, 'delayed response released');
        await Bun.sleep(100);
        await waitFor(() => ['succeeded', 'failed'].includes(h.run(runId).status), 'turn finished');
        expect({ status: h.run(runId).status, takeoverRefused, pendingRefused }).toEqual({
            status: 'succeeded',
            takeoverRefused: true,
            pendingRefused: true,
        });
        const finalItems = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
        const capturedOpens = finalItems.filter(
            item => item.body.kind === 'tool' && item.body.name === 'browser_open' && item.body.images?.length
        );
        expect(capturedOpens).toHaveLength(1);
    } finally {
        slowPage.release();
        if (child) {
            send(child, 'quit\n');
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

test.each([
    ['takeover', 'takeover-and-check'],
    ['disconnect', 'disconnect-and-check'],
    ['unexpected destruction', 'destroy-and-check'],
    ['renderer crash', 'crash-and-check'],
    ['cross-site navigation and takeover', 'takeover-and-check'],
    ['run cancellation', 'watch-destruction'],
])(
    '%s destroys a page blocked in mousedown without delivering the queued mouseup',
    async (_scenario, command) => {
        const dir = mkdtempSync(join(tmpdir(), 'clowdy-browser-fence-'));
        const desktop = resolve(import.meta.dir, '../../desktop');
        const unblock = latch();
        const finish = latch();
        const navigate = latch();
        const crossSite = _scenario === 'cross-site navigation and takeover';
        let openedPage = false;
        let held = false;
        let mouseup = false;
        let popup = false;
        let pageRequests = 0;
        const server = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
                const path = new URL(request.url).pathname;
                if (path === '/hold') {
                    held = true;
                    await unblock.wait();
                    return new Response('ok');
                }
                if (path === '/up') {
                    mouseup = true;
                    return new Response('ok');
                }
                if (path === '/popup') {
                    popup = true;
                    return new Response('popup');
                }
                if (path === '/') pageRequests++;
                return new Response(
                    `<button style="width:200px;height:100px">Hold</button><script>
                document.querySelector('button').onmousedown = () => {
                    window.open('/popup');
                    const request = new XMLHttpRequest(); request.open('GET', '/hold', false); request.send();
                };
                document.querySelector('button').onmouseup = () => fetch('/up');
            </script>`,
                    { headers: { 'content-type': 'text/html' } }
                );
            },
        });
        let leaseId = '';
        const engine = new ScriptEngine(async function* (turn) {
            yield { type: 'session', sessionId: `fence-${turn.number}` };
            const opened = yield* turn.call('browser_open', { url: `http://127.0.0.1:${server.port}/` });
            leaseId = opened.leaseId;
            openedPage = true;
            if (crossSite) {
                if (!(await turn.hold(navigate))) return;
                yield* turn.call('browser_navigate', { leaseId, url: `http://localhost:${server.port}/` });
            }
            try {
                yield* turn.call('browser_click', { leaseId, x: 30, y: 30 });
            } catch {
                // Takeover may reject the action while its input is in flight.
            }
            if (!(await turn.hold(finish))) return;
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
                },
                stdin: 'pipe',
                stdout: 'inherit',
                stderr: 'inherit',
            });
            await waitFor(() => existsSync(join(dir, 'ready')), 'Electron socket connected', 15000);
            const project = h.openRepo();
            const chat = h.ok('chat.create', { projectId: project.id }).chat;
            const runId = h.ok('chat.send', { chatId: chat.id, text: 'Click the blocked button' }).runId as string;
            if (crossSite) {
                await waitFor(() => openedPage || h.run(runId).status === 'failed', 'initial page');
                send(child, 'process-before\n');
                await waitFor(() => existsSync(join(dir, 'process-before')), 'initial renderer process');
                navigate.release();
            }
            await waitFor(() => held || h.run(runId).status === 'failed', 'blocked mousedown');
            if (!held) throw new Error(`Click did not reach mousedown: ${h.run(runId).error}`);
            if (crossSite) {
                send(child, 'process-after\n');
                await waitFor(() => existsSync(join(dir, 'process-after')), 'new renderer process');
                expect(readFileSync(join(dir, 'process-after'), 'utf8')).not.toBe(
                    readFileSync(join(dir, 'process-before'), 'utf8')
                );
            }
            expect(h.daemon.services.browser.valid({ runId, chatId: chat.id }, leaseId)).toBe(true);
            send(child, `${command}\n`);
            if (command === 'watch-destruction') {
                await waitFor(() => existsSync(join(dir, 'watch-ready')), 'destruction watcher');
                h.ok('run.cancel', { runId });
            }
            await waitFor(() => existsSync(join(dir, 'destruction.json')), 'page destruction');
            const result = JSON.parse(readFileSync(join(dir, 'destruction.json'), 'utf8'));
            expect(result.destroyed).toBe(true);
            expect(
                result.state.tabs.some(
                    (tab: { interrupted?: boolean; url: string }) =>
                        tab.interrupted && tab.url === `http://${crossSite ? 'localhost' : '127.0.0.1'}:${server.port}/`
                )
            ).toBe(true);
            await waitFor(() => !h.daemon.services.browser.valid({ runId, chatId: chat.id }, leaseId), 'lease revoked');
            unblock.release();
            await Bun.sleep(300);
            expect(mouseup).toBe(false);
            expect(popup).toBe(false);
            expect(pageRequests).toBe(crossSite ? 2 : 1);
            send(child, 'check-interruption\n');
            await waitFor(() => existsSync(join(dir, 'interruption.json')), 'stable interruption state');
            const interruption = JSON.parse(readFileSync(join(dir, 'interruption.json'), 'utf8'));
            expect(interruption.tabs.some((tab: { interrupted?: boolean }) => tab.interrupted)).toBe(true);
            send(child, 'restore-interruption\n');
            await waitFor(() => existsSync(join(dir, 'restored.json')), 'restored interruption');
            const restored = JSON.parse(readFileSync(join(dir, 'restored.json'), 'utf8'));
            expect(restored.tabs.some((tab: { interrupted?: boolean }) => tab.interrupted)).toBe(true);
            expect(pageRequests).toBe(crossSite ? 2 : 1);
            send(child, 'reopen\n');
            await waitFor(() => pageRequests === (crossSite ? 3 : 2), 'explicit reopen');
        } finally {
            unblock.release();
            finish.release();
            navigate.release();
            if (child) {
                send(child, 'quit\n');
                const timeout = setTimeout(() => child?.kill('SIGKILL'), 2000);
                await child.exited;
                clearTimeout(timeout);
            }
            await h.stop();
            server.stop(true);
            rmSync(dir, { recursive: true, force: true });
            cleanTempDirs();
        }
    },
    45000
);
