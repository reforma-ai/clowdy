/**
 * Dictation on this computer (`.briefback/voice-dictation/plan.md`): where the recognizer and the model are, the
 * microphone permission, and the bridge's IPC. Everything stays on this computer: the page sends samples to main, main
 * to the utility process; nothing goes to the daemon or the network, except the model's own download when asked.
 */
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, net, systemPreferences, utilityProcess } from 'electron';

import { type MicrophoneAccess, SPEECH_CHANNELS } from '../../shared/speech';
import { PARAKEET_V3 } from './catalog';
import { type SpeechRuntime, SpeechService, type SpeechWorker } from './service';
import { VoiceActivityService, type VoiceWorker } from './voiceService';

const ADDON = 'sherpa-onnx.node';

/** Where this build keeps the recognizer: `Resources/speech` when packaged, `runtime/speech/<target>` in the checkout. */
export function speechRuntime(
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
    exists: (file: string) => boolean = existsSync
): SpeechRuntime {
    if (platform !== 'darwin' && platform !== 'win32')
        return { unsupported: 'Dictation is available on macOS and Windows' };

    const folder = app.isPackaged
        ? path.join(process.resourcesPath, 'speech')
        : path.join(app.getAppPath(), 'runtime', 'speech', `${platform}-${arch}`);
    const addon = path.join(folder, ADDON);

    return exists(addon) ? { addon } : { unsupported: 'This build of Clowdy has no speech recognizer' };
}

/** The recognizer's threads: most of the cores, so a clip is quick, but never all of them. */
export function recognizerThreads(cores: number = availableParallelism()): number {
    return Math.max(1, Math.min(4, cores - 1));
}

export function createSpeechService(): SpeechService {
    const runtime = speechRuntime();
    const voice =
        'addon' in runtime
            ? new VoiceActivityService({
                  addon: runtime.addon,
                  model: app.isPackaged
                      ? path.join(process.resourcesPath, 'speech/vad/silero_vad.onnx')
                      : path.join(app.getAppPath(), 'dist/main/speech/vad/silero_vad.onnx'),
                  fork: () =>
                      utilityProcess.fork(path.join(app.getAppPath(), 'dist/main/speech/voiceWorker.cjs'), [], {
                          serviceName: 'Clowdy Voice Detection',
                          stdio: 'inherit',
                      }) as unknown as VoiceWorker,
              })
            : undefined;
    return new SpeechService({
        model: PARAKEET_V3,
        root: path.join(app.getPath('userData'), 'speech'),
        runtime,
        voice,
        fetch: (url, init) => net.fetch(url, init),
        threads: recognizerThreads(),
        fork: () =>
            utilityProcess.fork(path.join(app.getAppPath(), 'dist/main/speech/speechWorker.cjs'), [], {
                serviceName: 'Clowdy Speech',
                stdio: 'inherit',
            }) as unknown as SpeechWorker,
        broadcast: state =>
            BrowserWindow.getAllWindows().forEach(window => window.webContents.send(SPEECH_CHANNELS.changed, state)),
    });
}

/** The system's microphone permission for the app; on macOS the system asks the person the first time. */
export async function microphoneAccess(
    platform: NodeJS.Platform = process.platform,
    system: Pick<typeof systemPreferences, 'getMediaAccessStatus' | 'askForMediaAccess'> = systemPreferences
): Promise<MicrophoneAccess> {
    if (platform !== 'darwin' && platform !== 'win32') return 'unknown';

    const status = system.getMediaAccessStatus('microphone');

    if (status === 'not-determined' && platform === 'darwin')
        return (await system.askForMediaAccess('microphone')) ? 'granted' : 'denied';

    return status === 'granted' || status === 'denied' || status === 'restricted' ? status : 'unknown';
}
