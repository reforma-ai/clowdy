/**
 * Dictation from the microphone to the draft, in an isolated Electron (own temporary profile, hidden window, no daemon):
 * Chromium's fake capture device plays a WAV file as the microphone, the renderer's fixture page records it with the
 * real recorder, the real preload and `SpeechService` transcribe it with the real worker, and the text must land in the
 * draft; the live words that show while it plays must never reach the draft. The system's microphone permission is
 * not asked (answered `granted`). Needs a Vite dev server of the renderer (apps/desktop/AGENTS.md, "Checking the UI
 * without a person") and an installed model folder.
 *
 *   bun scripts/check-dictation.ts --url 'http://127.0.0.1:5300/?fixtures=static' --model <folder> --wav <file>
 *     [--seconds 6] [--prefill <draft text>] [--expect word]... [--old-shell]
 *
 * The bundled voice detector answers the page as in the app; `--old-shell` leaves it out of main and of the page's bridge, as a
 * shell older than the detector does (the page then keeps the rolling live text). The
 * result names the decodes sent after Stop (`afterStop`) and the time from Stop to the text in the draft (`finalMs`).
 *
 * Electron is the `electron` package's (`CLOWDY_ELECTRON` names another binary). Exit 0 when every expected word is in
 * the draft, the prefilled text is kept before it, and the level meter moved.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildMain } from './main-bundle';
import { fetchSpeechRuntimes } from './speech-runtime';

function option(name: string): string | undefined {
    const at = process.argv.indexOf(`--${name}`);

    return at >= 0 ? process.argv[at + 1] : undefined;
}

const url = option('url');
const model = option('model');
const wav = option('wav');

if (!url || !model || !wav)
    throw new Error('Usage: bun scripts/check-dictation.ts --url <fixture page> --model <folder> --wav <file>');

const expect = process.argv.flatMap((arg, index) => (arg === '--expect' ? [process.argv[index + 1]!] : []));
const desktopRoot = path.resolve(import.meta.dir, '..');
const target = `${process.platform}-${process.arch}`;
const out = await mkdtemp(path.join(tmpdir(), 'clowdy-dictation-build-'));

try {
    await fetchSpeechRuntimes([target as 'darwin-arm64']);
    await buildMain(path.join(out, 'dist'));

    const entry = await Bun.build({
        entrypoints: [path.join(import.meta.dir, 'check-dictation-entry.ts')],
        outdir: out,
        naming: '[name].cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });

    if (!entry.success) throw new AggregateError(entry.logs, 'The check did not bundle');

    const electron = process.env.CLOWDY_ELECTRON ?? ((await import('electron')).default as unknown as string);
    const env = { ...process.env };

    delete env.ELECTRON_RUN_AS_NODE;
    env.CLOWDY_DICTATION_CHECK = JSON.stringify({
        url,
        wav: path.resolve(wav),
        model: path.resolve(model),
        addon: path.join(desktopRoot, 'runtime', 'speech', target, 'sherpa-onnx.node'),
        worker: path.join(out, 'dist/main/speech/speechWorker.cjs'),
        oldShell: process.argv.includes('--old-shell'),
        voice: process.argv.includes('--old-shell')
            ? undefined
            : {
                  worker: path.join(out, 'dist/main/speech/voiceWorker.cjs'),
                  model: path.join(out, 'dist/main/speech/vad/silero_vad.onnx'),
              },
        preload: path.join(out, 'dist/preload/index.cjs'),
        seconds: Number(option('seconds') ?? 6),
        expect,
        prefill: option('prefill'),
    });

    const child = Bun.spawn([electron, path.join(out, 'check-dictation-entry.cjs')], {
        env,
        stdio: ['ignore', 'inherit', 'inherit'],
    });

    process.exitCode = await child.exited;
} finally {
    await rm(out, { recursive: true, force: true });
}
