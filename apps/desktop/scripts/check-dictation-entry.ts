/**
 * Electron main for `check-dictation.ts`, bundled by it. A hidden window loads the renderer's fixture page (Vite, no
 * daemon) with the real preload, so the page's `window.desktop.speech` is the real bridge, answered here by the real
 * `SpeechService` with the real worker and an installed model. Chromium's fake capture device plays a WAV file as the
 * microphone. The page presses Dictate, waits, presses Stop, and the check reads the draft: the recorder, the decode
 * and resampling, the IPC, the recognizer and the insertion all run as they do in the app. Prints one JSON line.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, net, session, utilityProcess } from 'electron';

import { isTrustedUrl, originOf, restrictPermissions } from '../src/main/security';
import { PARAKEET_V3 } from '../src/main/speech/catalog';
import { registerSpeechIpc } from '../src/main/speech/ipc';
import { SpeechService, type SpeechWorker } from '../src/main/speech/service';
import { VoiceActivityService, type VoiceWorker } from '../src/main/speech/voiceService';
import { IPC_CHANNELS } from '../src/shared/bridge';

interface CheckInput {
    url: string;
    wav: string;
    model: string;
    addon: string;
    worker: string;
    /** The voice detector's worker and model; unset to answer as a shell without it. */
    voice?: { worker: string; model: string };
    /** The page's bridge as a shell without the detector has it: no voice methods. */
    oldShell?: boolean;
    preload: string;
    seconds: number;
    expect: string[];
    /** Typed into the draft before dictating: it must stay, with the text after it. */
    prefill?: string;
}

const input = JSON.parse(process.env.CLOWDY_DICTATION_CHECK!) as CheckInput;
const userData = mkdtempSync(path.join(tmpdir(), 'clowdy-dictation-check-'));

app.setPath('userData', userData);
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', `${input.wav}%noloop`);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// The fake capture device reads the file in the audio service, whose sandbox refuses it. This check's own process only.
app.commandLine.appendSwitch('disable-features', 'AudioServiceSandbox');

const origin = originOf(input.url)!;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function finish(result: object, code: number): void {
    console.log(JSON.stringify(result));
    // The utility process may still hold files in the profile; a leftover temporary folder is harmless.
    try {
        rmSync(userData, { recursive: true, force: true, maxRetries: 3 });
    } catch {}
    app.exit(code);
}

app.whenReady().then(async () => {
    // The model downloaded once for these checks, installed by link.
    mkdirSync(path.join(userData, 'speech', 'models'), { recursive: true });
    symlinkSync(input.model, path.join(userData, 'speech', 'models', PARAKEET_V3.id));

    const speech = new SpeechService({
        model: PARAKEET_V3,
        root: path.join(userData, 'speech'),
        runtime: { addon: input.addon },
        voice:
            input.voice &&
            new VoiceActivityService({
                addon: input.addon,
                model: input.voice.model,
                fork: () =>
                    utilityProcess.fork(input.voice!.worker, [], {
                        serviceName: 'Clowdy Voice Detection check',
                        stdio: 'inherit',
                    }) as unknown as VoiceWorker,
            }),
        fetch: (url, init) => net.fetch(url, init),
        threads: 4,
        fork: () =>
            utilityProcess.fork(input.worker, [], {
                serviceName: 'Clowdy Speech check',
                stdio: 'inherit',
            }) as unknown as SpeechWorker,
        broadcast: state =>
            BrowserWindow.getAllWindows().forEach(window => window.webContents.send('desktop:speech-changed', state)),
    });
    const transcribed: string[] = [];
    /** The decodes sent after Stop was pressed: what finishing the text cost. */
    const afterStop: string[] = [];
    let stoppedAt: number | undefined;
    let voiceCalls = 0;
    const transcribe = speech.transcribe.bind(speech);
    const voiceActivity = speech.voiceActivity.bind(speech);

    speech.transcribe = async (id, samples) => {
        const started = Date.now();
        const text = await transcribe(id, samples);
        const line = `${(samples.length / 16_000).toFixed(2)}s in ${Date.now() - started} ms: ${text}`;

        transcribed.push(line);
        if (stoppedAt !== undefined && started >= stoppedAt) afterStop.push(line);

        return text;
    };
    speech.voiceActivity = (owner, id, samples) => {
        voiceCalls++;

        return voiceActivity(owner, id, samples);
    };

    // The app's own rule, for the dev server's origin: audio only, top frame. The system prompt is not part of this check.
    restrictPermissions(session.defaultSession, origin);
    // The preload's synchronous calls: no daemon (the page uses its fixtures), no native scroll.
    for (const channel of [
        IPC_CHANNELS.getDaemon,
        IPC_CHANNELS.nativeScrollAvailable,
        IPC_CHANNELS.nativeScrollSnapshot,
    ])
        ipcMain.on(channel, event => {
            event.returnValue = null;
        });
    registerSpeechIpc(
        ipcMain,
        event => {
            if (event.senderFrame !== event.sender.mainFrame || !isTrustedUrl(event.senderFrame?.url, origin))
                throw new Error('Untrusted sender');
        },
        speech,
        async () => 'granted'
    );

    const window = new BrowserWindow({
        show: false,
        width: 1200,
        height: 800,
        webPreferences: {
            preload: input.preload,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            backgroundThrottling: false,
        },
    });
    const page = <T>(script: string) => window.webContents.executeJavaScript(script) as Promise<T>;
    const waitFor = async (script: string, ms: number) => {
        for (const end = Date.now() + ms; Date.now() < end; await delay(100)) if (await page<boolean>(script)) return;

        throw new Error(`Timed out waiting for ${script}`);
    };
    const press = (label: string) => page<void>(`document.querySelector('[aria-label="${label}"]').click()`);
    const draft = () =>
        page<string>(
            `[...document.querySelectorAll('[contenteditable="true"]')].map(element => element.textContent).join('\\n')`
        );

    try {
        console.error('Loading the fixture page');
        await window.loadURL(input.url);
        console.error('Loaded');
        await waitFor(`!!document.querySelector('[aria-label="Dictate"]')`, 30_000);

        if (input.oldShell) {
            await page<void>(
                `(() => { const { voiceActivity, closeVoiceActivity, ...bridge } = window.desktop.speech; window.__clowdy.dictation.start(bridge); })()`
            );
            await waitFor(`window.__clowdy.dictation.ready && !window.__clowdy.dictation.bridge.voiceActivity`, 10_000);
        }

        if (input.prefill) {
            await page<void>(
                `(() => { const editor = document.querySelector('[contenteditable="true"]'); editor.focus(); document.execCommand('insertText', false, ${JSON.stringify(input.prefill)}); })()`
            );
            await delay(300);
        }

        const before = await draft();

        const pressed = Date.now();

        await press('Dictate');
        await waitFor(`!!document.querySelector('[aria-label="Stop and add to draft"]')`, 10_000);

        // From Dictate to the recording on show: the file plays from the start of this, so speech in it before then is not one a person would make.
        const openMs = Date.now() - pressed;

        const recordingStarted = Date.now();
        // The meter's loudest reading while the file plays: the live level the person sees. The live words as they change, with the time they
        // showed, and whether any of them reached the draft while recording (they must not).
        let level = 0;
        const live: string[] = [];
        let draftChanged = false;

        for (const end = Date.now() + input.seconds * 1000; Date.now() < end; await delay(100)) {
            level = Math.max(level, await page<number>('window.__clowdy?.dictation?.level?.() ?? 0'));

            const words = await page<string>(
                `document.querySelector('[data-dictation-provisional]')?.textContent ?? ''`
            );

            if (words && words !== live[live.length - 1]?.replace(/^[\d.]+s: /, ''))
                live.push(`${((Date.now() - recordingStarted) / 1000).toFixed(1)}s: ${words}`);
            if ((await draft()) !== before) draftChanged = true;
        }

        const stopped = Date.now();

        stoppedAt = stopped;

        await press('Stop and add to draft');
        await waitFor(
            `!document.querySelector('[aria-label="Stop and add to draft"], [aria-label="Cancel transcription"]')`,
            60_000
        );

        const finalMs = Date.now() - stopped;

        await delay(300);

        const after = await draft();
        const liveLeft = await page<boolean>(`!!document.querySelector('[data-dictation-provisional]')`);
        const phase = await page<string>('window.__clowdy?.dictation?.phase?.kind ?? "unknown"');
        const missing = input.expect.filter(word => !after.toLowerCase().includes(word.toLowerCase()));
        const kept = !input.prefill || after.startsWith(input.prefill);

        finish(
            {
                before,
                after,
                kept,
                transcribed,
                afterStop,
                voiceCalls,
                level,
                phase,
                missing,
                live,
                draftChanged,
                liveLeft,
                finalMs,
                openMs,
            },
            missing.length === 0 && kept && level > 0 && !draftChanged && !liveLeft ? 0 : 1
        );
    } catch (error) {
        finish({ error: String(error), transcribed, draft: await draft().catch(() => null) }, 1);
    }
});
