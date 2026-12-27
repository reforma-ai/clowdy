/** Disposable Linux fixture; run explicitly with bun test ./test/hosted-runtime-real.ts. */
import { afterAll, expect, spyOn, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';

import { workerStoreFor } from '../src/backend/client';
import { HostedAgent } from '../src/browser/hosted-agent';
import { createHostedAdmissionRuntime } from '../src/browser/hostedRuntime';
import { resultImages } from '../src/engine/tool-result';
import { toolsFor } from '../src/runs/tools';
import { closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, GateEngine, scriptEngines, toolDeps, waitFor } from './helpers';

if (process.platform !== 'linux' || !process.env.CLOWDY_HOSTED_BROWSER)
    throw new Error('Disposable sandboxed Linux Chromium is required');
const signal = () => new AbortController().signal;
afterAll(closeFixtures);
afterAll(cleanTempDirs);

test('authenticated ordinary hosted run creates, navigates and controls its held tab without a viewer', async () => {
    const page: Bun.Server<undefined> = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request): Response {
            const path = new URL(request.url).pathname;
            if (path === '/redirect') return Response.redirect(`http://localhost:${page.port}/secret`, 302);
            return new Response(
                `<title>Runtime fixture</title><h1>${path === '/secret' ? 'Denied secret payload' : `Approved page ${path}`}</h1>
                <button style="position:absolute;left:20px;top:100px;width:160px;height:40px" onclick="this.textContent='Clicked';document.querySelector('input').focus()">Fixture action</button>
                <input aria-label="Editor" autofocus>`,
                { headers: { 'content-type': 'text/html' } }
            );
        },
    });
    const url = `http://127.0.0.1:${page.port}/`;
    const f = await fixture({ engines: scriptEngines(new GateEngine()) });
    const project = f.h.openRepo();
    workerStoreFor(f.h.config.dataDir).link(project.id, f.backendId, f.space.id);
    const command = async (type: string, values: Record<string, unknown>) => {
        const response = await f.remote(f.client.token, 'commands', 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type, requestId: crypto.randomUUID(), ...values }),
        });
        expect(response.ok).toBe(true);
        const reply = (await response.json()) as { ok: boolean; data: any };
        expect(reply.ok).toBe(true);
        return reply.data;
    };
    const { chat } = await command('chat.create', { projectId: project.id, engine: 'fake' });
    const { runId } = await command('chat.send', { chatId: chat.id, text: 'Hosted runtime fixture' });
    const owner = { runId, chatId: chat.id };
    const services = f.h.daemon.services;
    const executions = services.hostedExecutions!;
    const binding = executions.read(owner)!;
    expect(binding.actor.userId).toBe(f.user.id);
    const hosted = services.hostedBrowser!;
    const broker = services.browser;
    const runtime = createHostedAdmissionRuntime({ executions, hosted, broker });
    const approved: string[] = [];
    const approve = async (origin: string) => {
        approved.push(origin);
        return origin === new URL(url).origin;
    };
    const approval = spyOn(services.runs, 'approveSite').mockImplementation(async (_run, origin) => approve(origin));
    const toolRepl = (toolOwner: typeof owner, admission: typeof runtime) => {
        const tool = toolsFor(
            { ...toolDeps(services), browser: broker, browserAdmission: admission },
            f.h.run(toolOwner.runId),
            'default'
        ).find(tool => tool.name === 'computer_js')!;
        return {
            execute: (code: string, callSignal: AbortSignal) =>
                tool.execute({ title: 'Runtime fixture', code }, callSignal),
            stop() {},
        };
    };
    const repl = toolRepl(owner, runtime);
    try {
        approval.mockResolvedValueOnce(false);
        await expect(repl.execute(`await tab.goto(${JSON.stringify(url)})`, signal())).rejects.toThrow('denied');
        const first = await repl.execute(
            `await tab.goto(${JSON.stringify(url)}); return await tab.getAXState()`,
            signal()
        );
        expect(JSON.stringify(first)).toContain('Approved page /');
        const renderers = readdirSync('/proc')
            .filter(id => /^\d+$/.test(id))
            .flatMap(id => {
                try {
                    const command = readFileSync(`/proc/${id}/cmdline`, 'utf8');
                    return command.includes('--type=renderer')
                        ? [{ command, status: readFileSync(`/proc/${id}/status`, 'utf8') }]
                        : [];
                } catch {
                    return [];
                }
            });
        expect(renderers.length).toBeGreaterThan(0);
        expect(
            renderers.every(
                renderer =>
                    !renderer.command.includes('--no-sandbox') &&
                    /Seccomp:\s+2/.test(renderer.status) &&
                    /NoNewPrivs:\s+1/.test(renderer.status)
            )
        ).toBe(true);
        expect(approved).toContain(new URL(url).origin);
        const shot = await repl.execute('return await tab.screenshot()', signal());
        expect(resultImages(shot).length > 0).toBe(true);
        expect(
            JSON.stringify(await repl.execute('await tab.click([50,120]); return await tab.getAXState()', signal()))
        ).toContain('Clicked');
        await repl.execute(
            'await tab.typeText(null,"Hi 世界🙂"); await tab.pressKey(null,"Backspace"); await tab.typeText(null,"!")',
            signal()
        );
        expect(JSON.stringify(await repl.execute('return await tab.getAXState({full:true})', signal()))).toContain(
            'Hi 世界!'
        );
        const next = await repl.execute(
            `await tab.goto(${JSON.stringify(`${url}next`)}); return await tab.getAXState()`,
            signal()
        );
        expect(JSON.stringify(next)).toContain('Approved page /next');
        await expect(repl.execute('await tab.goto("file:///etc/passwd")', signal())).rejects.toThrow();
        let denied: unknown;
        try {
            denied = await repl.execute(
                `await tab.goto(${JSON.stringify(`${url}redirect`)}); return await tab.getAXState()`,
                signal()
            );
        } catch (error) {
            denied = String(error);
        }
        expect(JSON.stringify(denied)).not.toContain('Denied secret payload');
        expect(approved).toContain(`http://localhost:${page.port}`);
        const { chat: adoptedChat } = await command('chat.create', { projectId: project.id, engine: 'fake' });
        const adopted = await command('chat.send', { chatId: adoptedChat.id, text: 'Adopt selected fixture' });
        const adoptedOwner = { runId: adopted.runId, chatId: adoptedChat.id };
        const adoptedExecution = executions.read(adoptedOwner)!;
        const sessionId = crypto.randomUUID();
        // The manual session is created through the authenticated worker endpoint, never an agent argument.
        const manual = await f.remote(f.client.token, `projects/${project.id}/browser-preview`, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'open', sessionId, url: `${url}manual?keep=1` }),
        });
        expect(manual.ok).toBe(true);
        await manual.arrayBuffer();
        const selected = await waitFor(async () => {
            const target = await hosted.inspectAgentTarget(adoptedExecution.actor, project.id, sessionId, signal());
            return target.url === `${url}manual?keep=1` ? target : undefined;
        }, 'manual target committed before authoritative selection');
        // A stale trusted selection fails before a hosted attachment is dispatched.
        const staleRuntime = createHostedAdmissionRuntime({
            executions,
            hosted,
            broker,
            resolveSelected: async () => ({
                ...selected,
                generation: 'stale-selection',
                lifetime: signal(),
                assertCurrent() {
                    throw new Error('Selection rotated');
                },
            }),
        });
        const attach = spyOn(hosted, 'attachAgent');
        try {
            await expect(
                toolRepl(adoptedOwner, staleRuntime).execute('await tab.attachSelected()', signal())
            ).rejects.toThrow('Selection rotated');
            expect(attach.mock.calls.length).toBe(0);
        } finally {
            attach.mockRestore();
        }
        const { chat: rotationChat } = await command('chat.create', { projectId: project.id, engine: 'fake' });
        const rotationRun = await command('chat.send', { chatId: rotationChat.id, text: 'Selection rotation fixture' });
        const rotationOwner = { runId: rotationRun.runId, chatId: rotationChat.id };
        const rotationExecution = executions.read(rotationOwner)!;
        const rotation = new AbortController();
        const rotationRuntime = createHostedAdmissionRuntime({
            executions,
            hosted,
            broker,
            resolveSelected: async execution =>
                execution === rotationExecution
                    ? {
                          ...selected,
                          generation: 'rotation-selection',
                          lifetime: rotation.signal,
                          assertCurrent() {},
                      }
                    : undefined,
        });
        const rotating = toolRepl(rotationOwner, rotationRuntime);
        expect(
            String(
                await rotating.execute('await tab.attachSelected(); return await tab.getAXState({full:true})', signal())
            )
        ).toContain('Approved page /manual');
        const ended = spyOn(broker, 'releaseAttachment');
        try {
            rotation.abort();
            expect(ended.mock.calls.length).toBeGreaterThan(0);
            await expect(rotating.execute('return await tab.getAXState()', signal())).rejects.toThrow();
            expect(rotationExecution.lifetime.aborted).toBe(false);
        } finally {
            ended.mockRestore();
            rotating.stop();
        }
        const selectedRuntime = createHostedAdmissionRuntime({
            executions,
            hosted,
            broker,
            resolveSelected: async execution =>
                execution === adoptedExecution
                    ? {
                          ...selected,
                          generation: 'fixture-selection-1',
                          lifetime: signal(),
                          assertCurrent() {},
                      }
                    : undefined,
        });
        const adopting = toolRepl(adoptedOwner, selectedRuntime);
        try {
            const result = await adopting.execute(
                'await tab.attachSelected(); return await tab.getAXState({full:true})',
                signal()
            );
            expect(JSON.stringify(result)).toContain('Approved page /manual');
            const after = await hosted.inspectAgentTarget(adoptedExecution.actor, project.id, sessionId, signal());
            expect(after.tabId).toBe(selected.tabId);
            expect(after.url).toBe(`${url}manual?keep=1`);
            const viewer = new AbortController();
            await hosted.subscribe(adoptedExecution.actor, project.id, sessionId, viewer.signal);
            viewer.abort();
            expect(
                JSON.stringify(await adopting.execute('return await tab.getAXState({full:true})', signal()))
            ).toContain('Approved page /manual');
            const screenshot = HostedAgent.prototype.screenshot;
            let entered!: () => void;
            let release!: () => void;
            const reached = new Promise<void>(resolve => {
                entered = resolve;
            });
            const held = new Promise<void>(resolve => {
                release = resolve;
            });
            const capture = spyOn(HostedAgent.prototype, 'screenshot').mockImplementation(async function (
                this: HostedAgent,
                ...args
            ) {
                const result = await screenshot.apply(this, args);
                entered();
                await held;
                return result;
            });
            const pending = adopting.execute('return await tab.screenshot()', signal());
            const outcome = pending.then(
                value => ({ value }),
                error => ({ error })
            );
            try {
                await reached;
                await hosted.request(
                    adoptedExecution.actor,
                    project.id,
                    { action: 'open', sessionId, url: `${url}takeover` },
                    signal()
                );
                release();
                const rejected = await outcome;
                expect('error' in rejected).toBe(true);
                expect('value' in rejected).toBe(false);
            } finally {
                release();
                capture.mockRestore();
            }
            await expect(adopting.execute('return await tab.getAXState()', signal())).rejects.toThrow();
        } finally {
            adopting.stop();
        }
    } finally {
        repl.stop();
        approval.mockRestore();
        page.stop(true);
    }
});
