import {
    type MicrophoneAccess,
    SPEECH_BRIDGE_MAX_SECONDS,
    SPEECH_CHANNELS,
    SPEECH_SAMPLE_RATE,
} from '../../shared/speech';

import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { SpeechService } from './service';

export type SpeechIpcService = Pick<
    SpeechService,
    'state' | 'install' | 'cancelInstall' | 'remove' | 'transcribe' | 'cancelTranscription'
> &
    Partial<Pick<SpeechService, 'voiceActivity' | 'closeVoiceActivity' | 'closeVoiceOwner'>>;

const MAX_SAMPLES = (SPEECH_BRIDGE_MAX_SECONDS + 1) * SPEECH_SAMPLE_RATE;

function clipId(value: unknown): string {
    if (typeof value !== 'string' || !/^[\w-]{1,100}$/.test(value)) throw new Error('Invalid clip');

    return value;
}

/** The checks of what the page sent; each call comes from the app's own top-level page (`assertTrusted`). */
export function registerSpeechIpc(
    ipcMain: Pick<IpcMain, 'handle'>,
    assertTrusted: (event: IpcMainInvokeEvent) => void,
    service: SpeechIpcService,
    requestMicrophone: () => Promise<MicrophoneAccess>
): void {
    const watched = new WeakSet<IpcMainInvokeEvent['sender']>();
    const ownerFor = (event: IpcMainInvokeEvent): string => {
        const owner = String(event.sender.id);
        if (!watched.has(event.sender)) {
            watched.add(event.sender);
            event.sender.once('destroyed', () => service.closeVoiceOwner?.(owner));
            event.sender.on('render-process-gone', () => service.closeVoiceOwner?.(owner));
        }
        return owner;
    };
    ipcMain.handle(SPEECH_CHANNELS.voiceActivity, (event, id: unknown, samples: unknown) => {
        assertTrusted(event);
        if (
            !(samples instanceof Float32Array) ||
            samples.length === 0 ||
            samples.length > 16384 ||
            samples.length % 512 !== 0 ||
            samples.some(sample => !Number.isFinite(sample))
        )
            throw new Error('Invalid voice detection audio');
        const clip = clipId(id);
        if (!service.voiceActivity) throw new Error('Voice detection is unavailable');
        return service.voiceActivity(ownerFor(event), clip, samples);
    });
    ipcMain.handle(SPEECH_CHANNELS.closeVoiceActivity, (event, id: unknown) => {
        assertTrusted(event);
        service.closeVoiceActivity?.(String(event.sender.id), clipId(id));
    });
    ipcMain.handle(SPEECH_CHANNELS.state, event => {
        assertTrusted(event);

        return service.state();
    });
    ipcMain.handle(SPEECH_CHANNELS.install, event => {
        assertTrusted(event);

        return service.install();
    });
    ipcMain.handle(SPEECH_CHANNELS.cancelInstall, event => {
        assertTrusted(event);

        return service.cancelInstall();
    });
    ipcMain.handle(SPEECH_CHANNELS.remove, event => {
        assertTrusted(event);

        return service.remove();
    });
    ipcMain.handle(SPEECH_CHANNELS.microphone, event => {
        assertTrusted(event);

        return requestMicrophone();
    });
    ipcMain.handle(SPEECH_CHANNELS.transcribe, (event, id: unknown, samples: unknown) => {
        assertTrusted(event);

        if (!(samples instanceof Float32Array) || samples.length === 0 || samples.length > MAX_SAMPLES)
            throw new Error('Invalid recording');

        return service.transcribe(clipId(id), samples);
    });
    ipcMain.handle(SPEECH_CHANNELS.cancelTranscription, (event, id: unknown) => {
        assertTrusted(event);
        service.cancelTranscription(clipId(id));
    });
}
