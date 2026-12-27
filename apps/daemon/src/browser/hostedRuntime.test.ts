import { expect, test } from 'bun:test';

import { createHostedAdmissionRuntime } from './hostedRuntime';

import type { BrowserBroker } from './broker';
import type { HostedExecution } from './hostedExecution';
import type { HostedRuntimeOptions } from './hostedRuntime';

test('never falls back to Desktop after observing a verified execution', async () => {
    const owner = { runId: 'run', chatId: 'chat' };
    let execution = { executionId: 'turn' } as HostedExecution | undefined;
    const runtime = createHostedAdmissionRuntime({
        executions: { daemonId: '00000000-0000-4000-8000-000000000001', read: () => execution, assertCurrent() {} },
        hosted: {} as HostedRuntimeOptions['hosted'],
        broker: {} as BrowserBroker,
    });
    expect(runtime.currentExecution(owner)).toBe('turn');
    execution = undefined;
    await expect(runtime.select(owner, { kind: 'attach-selected' }, new AbortController().signal)).rejects.toThrow(
        'unavailable'
    );
});

test('keeps a never-captured run native without consulting hosted browser hooks', async () => {
    const runtime = createHostedAdmissionRuntime({
        executions: {
            daemonId: '00000000-0000-4000-8000-000000000001',
            read: () => undefined,
            assertCurrent() {
                throw new Error('Unexpected authority check');
            },
        },
        hosted: {} as HostedRuntimeOptions['hosted'],
        broker: {} as BrowserBroker,
    });
    expect(
        await runtime.select(
            { runId: 'run', chatId: 'chat' },
            { kind: 'attach-selected' },
            new AbortController().signal
        )
    ).toEqual({ kind: 'native' });
});

test('refuses selection rotated while attachment opens and releases that late grant', async () => {
    const lifetime = new AbortController().signal;
    const execution = {
        executionId: 'execution',
        owner: { runId: 'run', chatId: 'chat' },
        actor: { owner: true },
        projectId: 'project',
        place: { folderId: 'folder' },
        lifetime,
    } as HostedExecution;
    let selected = true;
    let reached!: () => void;
    const entered = new Promise<void>(resolve => {
        reached = resolve;
    });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => {
        finish = resolve;
    });
    let released = false;
    const target = { sessionId: 'session', tabId: 'tab', url: 'https://example.test/' };
    const runtime = createHostedAdmissionRuntime({
        executions: { daemonId: '00000000-0000-4000-8000-000000000001', read: () => execution, assertCurrent() {} },
        broker: {} as BrowserBroker,
        hosted: {
            inspectAgentTarget: async () => target,
            createAgent: async () => {
                throw new Error('Unexpected creation');
            },
            attachAgent: async () => {
                reached();
                await gate;
                return {
                    leaseId: 'lease',
                    actionId: 'action',
                    result: { ...target, title: 'Page', generation: 1 },
                    release: () => {
                        released = true;
                    },
                };
            },
        },
        resolveSelected: async () => ({
            ...target,
            generation: 'selection',
            lifetime,
            assertCurrent() {},
            assertSelected() {
                if (!selected) throw new Error('Selection changed');
            },
        }),
    });
    const admitted = await runtime.select(execution.owner, { kind: 'attach-selected' }, lifetime);
    if (admitted.kind !== 'hosted') throw new Error('Expected hosted');
    const opening = admitted.open({ kind: 'attach-selected' }, lifetime);
    await entered;
    selected = false;
    finish();
    await expect(opening).rejects.toThrow('Selection changed');
    expect(released).toBe(true);
});

test('refuses native fallback when eager capture failed before first tool read', async () => {
    const runtime = createHostedAdmissionRuntime({
        executions: {
            daemonId: '00000000-0000-4000-8000-000000000001',
            read: () => undefined,
            hostedRequired: () => true,
            assertCurrent() {},
        },
        hosted: {} as HostedRuntimeOptions['hosted'],
        broker: {} as BrowserBroker,
    });
    expect(() => runtime.currentExecution({ runId: 'run', chatId: 'chat' })).toThrow('unavailable');
    await expect(
        runtime.select(
            { runId: 'run', chatId: 'chat' },
            { kind: 'create', url: 'https://example.test/' },
            new AbortController().signal
        )
    ).rejects.toThrow('unavailable');
});

test('selected intent waits for eager execution grant and refuses its denial before selection', async () => {
    const signal = new AbortController().signal;
    const execution = {
        executionId: 'execution',
        owner: { runId: 'run', chatId: 'chat' },
        lifetime: signal,
    } as HostedExecution;
    let deny!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, reject) => {
        deny = reject;
    });
    let selections = 0;
    const runtime = createHostedAdmissionRuntime({
        executions: {
            daemonId: '00000000-0000-4000-8000-000000000001',
            read: () => execution,
            assertCurrent() {},
            verify: async () => pending,
        },
        hosted: {} as HostedRuntimeOptions['hosted'],
        broker: {} as BrowserBroker,
        resolveSelected: async () => {
            selections++;
            return undefined;
        },
    });
    const selecting = runtime.select(execution.owner, { kind: 'attach-selected' }, signal);
    await Promise.resolve();
    expect(selections).toBe(0);
    deny(new Error('Execution grant denied'));
    await expect(selecting).rejects.toThrow('Execution grant denied');
    expect(selections).toBe(0);
});
