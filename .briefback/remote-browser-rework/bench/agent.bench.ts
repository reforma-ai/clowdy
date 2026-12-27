/**
 * An agent of an enrolled client works on a hosted tab, with real Chromium, the way a run reaches it. Reports the time
 * of each step and how many times it asked the relay whether the grant still holds. Run with run.sh.
 */
import { test } from 'bun:test';

import { WorkerExecutionGrantClient } from '../../../apps/daemon/src/backend/worker/executionGrants';
import { createHostedTargetAuthority } from '../../../apps/daemon/src/browser/hostedAuthority';
import { createHostedAdmissionRuntime } from '../../../apps/daemon/src/browser/hostedRuntime';
import { HostedBrowserTargets } from '../../../apps/daemon/src/browser/hostedTargets';
import { toolsFor } from '../../../apps/daemon/src/runs/tools';
import { GateEngine, scriptEngines, toolDeps } from '../../../apps/daemon/test/helpers';
import { relay } from './relay';

const delay = Number(process.env.BENCH_DELAY ?? 25);

test(
    'hosted agent',
    async () => {
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: () =>
                new Response('<title>Bench</title><button>Go</button><input autofocus>', {
                    headers: { 'content-type': 'text/html' },
                }),
        });
        const f = await relay(delay, 0, { engines: scriptEngines(new GateEngine()) });
        const command = async (type: string, values: object) => {
            const response = await f.remote('commands', 'POST', { type, requestId: crypto.randomUUID(), ...values });
            const reply = (await response.json()) as { ok: boolean; data: { chat: { id: string }; runId: string } };
            if (!reply.ok) throw new Error(JSON.stringify(reply));
            return reply.data;
        };
        let checks = 0;
        const grants = WorkerExecutionGrantClient.prototype as unknown as { dispatchCheckRpc(entry: unknown): unknown };
        const dispatch = grants.dispatchCheckRpc;
        grants.dispatchCheckRpc = function (entry) {
            checks++;
            return dispatch.call(this, entry);
        };
        try {
            const { chat } = await command('chat.create', { projectId: f.projectId, engine: 'fake' });
            const { runId } = await command('chat.send', { chatId: chat.id, text: 'Bench' });
            const services = f.h.daemon.services;
            const executions = services.hostedExecutions!;
            const hosted = services.hostedBrowser!;
            services.runs.approveSite = async () => true;
            const targets = new HostedBrowserTargets({
                store: services.store,
                hosted,
                authority: createHostedTargetAuthority(executions),
            });
            const browserAdmission = createHostedAdmissionRuntime({
                executions,
                hosted,
                broker: services.browser,
                targets,
            });
            const deps = { ...toolDeps(services), browser: services.browser, browserAdmission };
            const tool = toolsFor(deps, f.h.run(runId), 'default').find(({ name }) => name === 'computer_js')!;
            const report: Record<string, unknown> = { label: process.env.BENCH_LABEL, workerRoundTripMs: delay * 2 };
            const url = `http://127.0.0.1:${site.port}/`;
            for (const [name, code] of [
                ['open', `await tab.goto(${JSON.stringify(url)})`],
                ['read', 'return await tab.getAXState()'],
                ['click', 'await tab.click([20,20])'],
                ['type', 'await tab.typeText(null,"hello")'],
                ['screenshot', 'return await tab.screenshot()'],
                ['navigate', `await tab.goto(${JSON.stringify(`${url}next`)})`],
            ]) {
                checks = 0;
                const started = performance.now();
                await tool.execute({ title: 'Bench', code }, new AbortController().signal);
                report[name] = { ms: Math.round(performance.now() - started), checks };
            }
            console.log(JSON.stringify(report));
        } finally {
            await f.close();
            site.stop(true);
        }
    },
    60_000
);
