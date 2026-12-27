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
