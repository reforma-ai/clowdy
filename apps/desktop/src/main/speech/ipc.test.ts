import { describe, expect, test, vi } from 'vitest';

import { SPEECH_CHANNELS } from '../../shared/speech';
import { registerSpeechIpc, type SpeechIpcService } from './ipc';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

function setup(trusted = true) {
    const handlers = new Map<string, Handler>();
    const service = {
        state: vi.fn(async () => ({ model: {}, install: { status: 'missing' } })),
        install: vi.fn(async () => undefined),
        cancelInstall: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
        transcribe: vi.fn(async () => 'text'),
        cancelTranscription: vi.fn(),
    } as unknown as SpeechIpcService;
    const requestMicrophone = vi.fn(async () => 'granted' as const);

    registerSpeechIpc(
        { handle: (channel: string, handler: Handler) => void handlers.set(channel, handler) } as never,
        () => {
            if (!trusted) throw new Error('Untrusted sender');
        },
        service,
        requestMicrophone
    );

    return {
        call: (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args),
        service,
        requestMicrophone,
    };
}

describe('registerSpeechIpc', () => {
    test('passes a valid clip through', async () => {
        const { call, service } = setup();
        const samples = new Float32Array(16_000);

        await expect(call(SPEECH_CHANNELS.transcribe, 'clip-1', samples)).resolves.toBe('text');
        expect(service.transcribe).toHaveBeenCalledWith('clip-1', samples);
    });

    test.each([
        ['an array', 'clip', [0, 1]],
        ['an empty clip', 'clip', new Float32Array(0)],
        ['a clip over the limit', 'clip', new Float32Array(122 * 16_000)],
        ['a bad id', '../x', new Float32Array(10)],
        ['a missing id', undefined, new Float32Array(10)],
    ])('refuses %s', (_name, id, samples) => {
        const { call, service } = setup();

        expect(() => call(SPEECH_CHANNELS.transcribe, id, samples)).toThrow(/Invalid/);
        expect(service.transcribe).not.toHaveBeenCalled();
    });

    test('every channel checks the sender', () => {
        const { call, service, requestMicrophone } = setup(false);

        for (const channel of Object.values(SPEECH_CHANNELS).filter(channel => channel !== SPEECH_CHANNELS.changed))
            expect(() => call(channel, 'clip', new Float32Array(10))).toThrow('Untrusted sender');

        expect(service.install).not.toHaveBeenCalled();
        expect(service.transcribe).not.toHaveBeenCalled();
        expect(requestMicrophone).not.toHaveBeenCalled();
    });

    test('cancel and the microphone reach the service', async () => {
        const { call, service } = setup();

        call(SPEECH_CHANNELS.cancelTranscription, 'clip-1');
        expect(service.cancelTranscription).toHaveBeenCalledWith('clip-1');
        await expect(call(SPEECH_CHANNELS.microphone)).resolves.toBe('granted');
    });
});
