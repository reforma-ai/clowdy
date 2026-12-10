/**
 * Real recognition through the shipped path: builds the main bundle (with `dist/main/speech/speechWorker.cjs`) into a
 * temporary folder and runs the worker in an Electron utility process on WAV files (16 kHz mono 16-bit), with the
 * recognizer of `runtime/speech/<this machine>` and an installed model folder. Prints what it heard per file. With
 * `--cancel`, the first clip is cancelled mid-way first (the process is killed, as the service does) and the rest run
 * in a new one. With `--live <seconds>`, each clip is also decoded as live dictation does it while recording: the
 * audio heard so far every `<seconds>`, one decode at a time, and the time of each decode is printed.
 *
 *   bun scripts/check-speech.ts --model <model folder> [--cancel] [--live <seconds>] <wav>...
 *
 * On macOS, `say -o x.aiff "<text>" && afconvert -f WAVE -d LEI16@16000 -c 1 x.aiff x.wav` makes a clip (`say -v Milena`
 * for Russian). Electron is the `electron` package's (`CLOWDY_ELECTRON` names another binary).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildMain } from './main-bundle';
import { fetchSpeechRuntimes } from './speech-runtime';

const args = process.argv.slice(2);
const modelAt = args.indexOf('--model');
const model = modelAt >= 0 ? args[modelAt + 1] : undefined;
const cancel = args.includes('--cancel');
const liveAt = args.indexOf('--live');
const live = liveAt >= 0 ? Number(args[liveAt + 1]) : undefined;
const wavs = args
    .filter((arg, index) => !arg.startsWith('--') && index !== modelAt + 1 && (liveAt < 0 || index !== liveAt + 1))
    .map(wav => path.resolve(wav));

if (!model || wavs.length === 0)
    throw new Error('Usage: bun scripts/check-speech.ts --model <folder> [--cancel] <wav>...');

const desktopRoot = path.resolve(import.meta.dir, '..');
const target = `${process.platform}-${process.arch}`;
const out = await mkdtemp(path.join(tmpdir(), 'clowdy-speech-check-'));

try {
    await fetchSpeechRuntimes([target as 'darwin-arm64']);
    await buildMain(path.join(out, 'dist'));

    const electron = process.env.CLOWDY_ELECTRON ?? ((await import('electron')).default as unknown as string);
    const env = { ...process.env };

    delete env.ELECTRON_RUN_AS_NODE;
    env.CLOWDY_SPEECH_CHECK = JSON.stringify({
        worker: path.join(out, 'dist/main/speech/speechWorker.cjs'),
        addon: path.join(desktopRoot, 'runtime', 'speech', target, 'sherpa-onnx.node'),
        model: path.resolve(model),
        wavs,
        cancel,
        live,
    });

    const child = Bun.spawn([electron, path.join(import.meta.dir, 'check-speech-main.cjs')], {
        env,
        stdio: ['ignore', 'inherit', 'inherit'],
    });

    process.exitCode = await child.exited;
} finally {
    await rm(out, { recursive: true, force: true });
}
