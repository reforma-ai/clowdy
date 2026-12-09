import { describe, expect, it, vi } from 'vitest';

import { VoiceActivityService, type VoiceWorker } from './voiceService';

function harness() {
    const workers: { reply: (flags: boolean[]) => void; killed: boolean; samples?: Float32Array }[] = [];
    const service = new VoiceActivityService({
        addon: '/addon',
        model: '/model',
        fork: () => {
            let message: (reply: { flags: boolean[] }) => void = () => undefined;
            const state = {
                reply: (flags: boolean[]) => message({ flags }),
                killed: false,
                samples: undefined as Float32Array | undefined,
            };
            workers.push(state);
            return {
                on: (event: string, listener: typeof message) => {
                    if (event === 'message') message = listener;
                },
                postMessage: ({ samples }: { samples: Float32Array }) => {
                    state.samples = samples;
                },
                kill: () => {
                    state.killed = true;
                    return true;
                },
            } as VoiceWorker;
        },
    });
    return { service, workers };
}

describe('VoiceActivityService', () => {
    it('keeps the same recording id isolated between windows and closes only its owner', async () => {
        const { service, workers } = harness();
        const first = service.activity('1', 'recording', new Float32Array(512));
        const second = service.activity('2', 'recording', new Float32Array(512));
        workers[0]!.reply([true]);
        workers[1]!.reply([false]);
        expect(await Promise.all([first, second])).toEqual([[true], [false]]);
        service.closeOwner('1');
        const resumed = service.activity('2', 'recording', new Float32Array(512));
        workers[1]!.reply([true]);
        expect({ firstKilled: workers[0]!.killed, secondKilled: workers[1]!.killed, result: await resumed }).toEqual({
            firstKilled: true,
            secondKilled: false,
            result: [true],
        });
        service.dispose();
    });

    it('rejects overlapping batches without changing the active result', async () => {
        const { service, workers } = harness();
        const active = service.activity('1', 'recording', new Float32Array(512));
        await expect(service.activity('1', 'recording', new Float32Array(512))).rejects.toThrow();
        workers[0]!.reply([true]);
        expect(await active).toEqual([true]);
        service.dispose();
    });

    it('bounds worker count and rejects an in-flight batch when closed', async () => {
        const { service } = harness();
        const first = service.activity('1', 'a', new Float32Array(512));
        const second = service.activity('1', 'b', new Float32Array(512));
        const ended = Promise.allSettled([first, second]);
        await expect(service.activity('2', 'c', new Float32Array(512))).rejects.toThrow();
        service.dispose();
        expect((await ended).map(result => result.status)).toEqual(['rejected', 'rejected']);
    });

    it('ends a stalled worker rather than leaving its batch pending', async () => {
        vi.useFakeTimers();
        try {
            const { service, workers } = harness();
            const pending = service.activity('1', 'a', new Float32Array(512));
            const result = expect(pending).rejects.toThrow();
            await vi.advanceTimersByTimeAsync(10_000);
            await result;
            expect(workers[0]!.killed).toBe(true);
            service.dispose();
        } finally {
            vi.useRealTimers();
        }
    });
});
