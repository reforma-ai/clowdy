// Electron main for `check-speech.ts`: runs the built speech worker in a real utility process on WAV files and prints
// what it heard as one JSON line. No window opens.
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { app, utilityProcess } = require('electron');

const { worker, addon, model, wavs, cancel, live } = JSON.parse(process.env.CLOWDY_SPEECH_CHECK);

/** 16-bit PCM mono WAV at 16 kHz, as `afconvert -f WAVE -d LEI16@16000 -c 1` writes it. */
function samplesOf(file) {
    const bytes = readFileSync(file);
    let offset = 12;

    while (offset < bytes.length) {
        const id = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);

        if (id === 'fmt ') {
            if (bytes.readUInt16LE(offset + 8) !== 1 || bytes.readUInt16LE(offset + 10) !== 1)
                throw new Error(`${file}: not mono PCM`);
            if (bytes.readUInt32LE(offset + 12) !== 16_000) throw new Error(`${file}: not 16 kHz`);
        }

        if (id === 'data') {
            const samples = new Float32Array(size / 2);

            for (let index = 0; index < samples.length; index++)
                samples[index] = bytes.readInt16LE(offset + 8 + index * 2) / 32_768;

            return samples;
        }

        offset += 8 + size + (size % 2);
    }

    throw new Error(`${file}: no data`);
}

const setup = {
    addon,
    encoder: path.join(model, 'encoder.int8.onnx'),
    decoder: path.join(model, 'decoder.int8.onnx'),
    joiner: path.join(model, 'joiner.int8.onnx'),
    tokens: path.join(model, 'tokens.txt'),
    threads: 4,
};

/** Decodes `samples` in `child` and resolves with the reply. */
function decode(child, id, samples) {
    return new Promise((resolve, reject) => {
        const onExit = code => reject(new Error(`worker exited ${code}`));

        child.once('message', reply => {
            child.off('exit', onExit);
            resolve(reply);
        });
        child.once('exit', onExit);
        child.postMessage({ type: 'transcribe', id, samples, sampleRate: 16_000, setup });
    });
}

app.whenReady().then(async () => {
    const results = [];
    let child = utilityProcess.fork(worker, [], { serviceName: 'Clowdy Speech check', stdio: 'inherit' });

    try {
        if (cancel) {
            // A cancel kills the process mid-clip; the next clip needs a new one, as the service does it.
            const exited = new Promise(resolve => child.once('exit', resolve));

            child.postMessage({
                type: 'transcribe',
                id: 'cancelled',
                samples: samplesOf(wavs[0]),
                sampleRate: 16_000,
                setup,
            });
            await new Promise(resolve => setTimeout(resolve, 200));
            child.kill();
            results.push({ cancelled: true, exitCode: await exited });
            child = utilityProcess.fork(worker, [], { serviceName: 'Clowdy Speech check', stdio: 'inherit' });
        }

        for (const [index, wav] of wavs.entries()) {
            const samples = samplesOf(wav);
            const started = Date.now();
            const reply = await new Promise((resolve, reject) => {
                child.once('message', resolve);
                child.once('exit', code => reject(new Error(`worker exited ${code}`)));
                child.postMessage({ type: 'transcribe', id: `clip-${index}`, samples, sampleRate: 16_000, setup });
            });

            results.push({
                wav: path.basename(wav),
                seconds: Number((samples.length / 16_000).toFixed(1)),
                ms: Date.now() - started,
                reply,
            });

            if (!live) continue;

            // What live dictation decodes while recording: the audio heard so far, every `live` seconds.
            const steps = [];

            for (let end = live * 16_000; end < samples.length + live * 16_000; end += live * 16_000) {
                const heard = samples.subarray(0, Math.min(end, samples.length));
                const at = Date.now();
                const partial = await decode(child, `live-${index}-${steps.length}`, heard);

                steps.push({
                    seconds: Number((heard.length / 16_000).toFixed(1)),
                    ms: Date.now() - at,
                    text: partial.text,
                });
            }

            results.push({ wav: path.basename(wav), live: steps });
        }

        console.log(JSON.stringify(results));
        child.kill();
        app.exit(0);
    } catch (error) {
        console.error(error);
        child.kill();
        app.exit(1);
    }
});
