import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { BrowserRepl } from '../src/browser/repl';
import { cleanTempDirs, GateEngine, gateEngines, startHarness, waitFor } from './helpers';

import type { Chat } from '@clowdy/protocol';

afterAll(cleanTempDirs);

const desktop = resolve(import.meta.dir, '../../desktop');
const electron = resolve(desktop, '../../node_modules/.bin/electron');

beforeAll(async () => {
    if (process.platform !== 'darwin' || !existsSync(electron)) return;
    // The CLI downloads its binary on first use and logs to stdout. Keep that output out of the fixture protocol.
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const ready = Bun.spawn([electron, '--version'], { env, stdout: 'ignore', stderr: 'inherit' });
    expect(await ready.exited).toBe(0);
}, 60_000);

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
                    '<title>Before</title><body style="height:100vh;margin:0" onclick="document.title=\'Clicked\'">Click<button style="position:absolute;left:100px;top:100px" onclick="event.stopPropagation();document.title=\'Ref clicked\'">Ref action</button></body>',
                    {
                        headers: { 'content-type': 'text/html' },
                    }
                ),
        });
        let child: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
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
                stdin: 'pipe',
                stdout: 'pipe',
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
            const repl = new BrowserRepl(broker, owner, async origin => origin === `http://127.0.0.1:${server.port}`);
            const address = `http://127.0.0.1:${server.port}/`;
            const navigated = await repl.execute(
                `return JSON.stringify(await tab.goto(${JSON.stringify(address)}));`,
                AbortSignal.timeout(5_000)
            );
            const navigationOutcome = navigated.text.split('\n').find(line => line.startsWith('\"Page: '));
            expect(navigationOutcome).toBeDefined();
            const navigationText = JSON.parse(navigationOutcome!);
            expect(navigationText).toContain('Page: Before');
            expect(navigationText).toContain(address);
            expect(navigationText).toContain('Generation:');
            await Bun.sleep(1800);
            const clicked = await repl.execute(
                'return JSON.stringify(await tab.click({x:10,y:10}));',
                AbortSignal.timeout(5_000)
            );
            expect(JSON.parse(clicked.text.split('\n')[0])).toBe('click sent');
            expect(clicked.text).toContain('Clicked');
            const resultFromScript = await repl.execute(
                'return await tab.getAXState({full:true});',
                AbortSignal.timeout(5_000)
            );
            expect(resultFromScript.text).toContain('Browser tab:');
            expect(resultFromScript.image).toBeUndefined();
            const ref = resultFromScript.text.match(/(\d+) button "Ref action"/);
            expect(ref).not.toBeNull();
            // Same URL, same tab, new document: the fixture performs the user's reload independently.
            child.stdin.write('reload\n');
            child.stdin.flush();
            await Bun.sleep(1000);
            await expect(
                repl.execute(`return await tab.click(${ref![1]});`, AbortSignal.timeout(5_000))
            ).rejects.toThrow('stale');
            await expect(
                repl.execute('return await tab.click({x:10,y:10});', AbortSignal.timeout(5_000))
            ).rejects.toThrow('Read the current page accessibility state');
            const recovered = await repl.execute(
                'return await tab.getAXState({full:true});',
                AbortSignal.timeout(5_000)
            );
            expect(recovered.text).toContain('Before');
            const reloadOutput = await child.stdout.getReader().read();
            const tabId = navigated.navigation?.tabId;
            if (!tabId) throw new Error('The browser did not report a tab ID');
            expect(new TextDecoder().decode(reloadOutput.value).trim()).toBe(tabId);
            const freshRef = recovered.text.match(/(\d+) button "Ref action"/);
            expect(freshRef).not.toBeNull();
            const refClicked = await repl.execute(
                `return await tab.click(${freshRef![1]});`,
                AbortSignal.timeout(5_000)
            );
            expect(refClicked.text).toContain('Ref clicked');
            const captured = await repl.execute('await tab.screenshot({fullPage:true});', AbortSignal.timeout(5_000));
            expect(captured.image?.mimeType).toBe('image/jpeg');
            broker.closeRun(runId);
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

async function runAgentFixture(scenario: 'elements' | 'background', success: string): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-agent-elements-'));
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
        const build = await Bun.build({
            entrypoints: [
                join(desktop, 'src/main/browser/browserAgent.ts'),
                join(desktop, 'scripts/check-browser-views-entry.ts'),
            ],
            outdir: dir,
            naming: '[name].cjs',
            target: 'node',
            format: 'cjs',
            external: ['electron'],
        });
        if (!build.success) throw new Error(`Browser fixture build failed: ${build.logs.join(', ')}`);
        const reactEntry = join(dir, 'react-entry.js');
        writeFileSync(
            reactEntry,
            `import React, {useState} from ${JSON.stringify(resolve(desktop, '../../node_modules/react/index.js'))};
                 import {createRoot} from ${JSON.stringify(resolve(desktop, '../../node_modules/react-dom/client.js'))};
                 function Fixture(){const [value,setValue]=useState(''); return React.createElement(React.Fragment,null,
                    React.createElement('input',{'aria-label':'React input',value,onChange:e=>setValue(e.target.value)}),
                    React.createElement('output',null,value));}
                 createRoot(document.getElementById('react')).render(React.createElement(Fixture));`
        );
        const reactBuild = await Bun.build({
            entrypoints: [reactEntry],
            outdir: dir,
            naming: 'react-fixture.js',
            target: 'browser',
        });
        if (!reactBuild.success) throw new Error(`React fixture build failed: ${reactBuild.logs.join(', ')}`);
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            CLOWDY_AGENT_FIXTURE: scenario,
            CLOWDY_AGENT_BUNDLE: join(dir, 'browserAgent.cjs'),
            CLOWDY_VIEWS_BUNDLE: join(dir, 'check-browser-views-entry.cjs'),
            CLOWDY_REACT_FIXTURE: join(dir, 'react-fixture.js'),
        };
        delete env.ELECTRON_RUN_AS_NODE;
        const fixture = Bun.spawn(
            [
                electron,
                join(desktop, 'scripts/check-browser-agent-main.cjs'),
                `--user-data-dir=${join(dir, 'profile')}`,
            ],
            {
                env,
                stdout: 'pipe',
                stderr: 'pipe',
            }
        );
        child = fixture;
        const [stdout, stderr, exit] = await Promise.all([
            new Response(fixture.stdout).text(),
            new Response(fixture.stderr).text(),
            fixture.exited,
        ]);
        if (exit !== 0) throw new Error(`Isolated Electron exited ${exit}: ${stdout}\n${stderr}`);
        expect(stdout).toContain(success);
    } finally {
        child?.kill();
        if (child) await child.exited;
        rmSync(dir, { recursive: true, force: true });
    }
}

test.skipIf(process.platform !== 'darwin' || !existsSync(electron))(
    'the isolated Electron page supports element actions and rejects unsafe refs',
    () => runAgentFixture('elements', 'PASS Stage 5 element actions'),
    // A native mouse event can pause a synthetic drag on an interactive test machine.
    { timeout: 60_000, retry: 2 }
);

test.skipIf(process.platform !== 'darwin' || !existsSync(electron))(
    'an agent keeps its browser tab when the user switches spaces',
    () => runAgentFixture('background', 'PASS background tab across spaces'),
    20_000
);
