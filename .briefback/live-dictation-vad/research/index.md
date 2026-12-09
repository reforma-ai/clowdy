# Offline VAD for live dictation

Research for CLO-722, checked 2026-12-09. Scope: choose a local speech detector that can prevent repeated live decoding during pauses without changing final recording transcription. No microphone or app was run for this investigation.

## Recommendation

Use native Silero VAD through the existing Sherpa runtime, with the approved pinned bundled model and shell bridge. The parent measured false positives on generated chord music with the small WebRTC prototype and approved the native choice. The real Silero classification check rejected all 625 frames of each 20-second silence, generated instrumental and seeded-noise input, while retaining similar synthetic English/Russian speech detection over music. See [native measurements](../checks-vad.md) for exact configuration, hashes, timings and limits. The installed-shell-compatible WebRTC path remains a smaller fallback candidate, but did not meet the reported music requirement in the parent experiment. Final recording transcription should remain unchanged.

VAD does not identify the person dictating. Vocals, nearby speakers and concurrent speech can all count as speech.

## Existing runtime and compatibility

- `apps/desktop/scripts/speech-runtime.ts` pins Sherpa-ONNX native packages to 2.0.3 with per-platform SHA-512 integrity. The runtime already includes ONNX Runtime; no new native inference engine is needed for Silero.
- `apps/desktop/src/main/speech/speechWorker.ts` calls the native addon directly. Its current protocol accepts only transcription requests, creates an offline Parakeet recognizer, and has no persistent VAD session.
- The [Sherpa 2.0.3 VAD wrapper](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.3/scripts/node-addon-api/lib/vad.js) exposes the addon's `createVoiceActivityDetector`, `voiceActivityDetectorAcceptWaveform`, `voiceActivityDetectorIsDetected`, completed-segment queue, reset and flush functions. Its `front(false)` avoids external buffers, relevant to Electron's external-buffer restriction. The 2.0.3 source was inspected; the installed native exports were not executed.
- `apps/desktop/src/shared/speech.ts` exposes only state, model installation/removal, microphone permission, transcription and cancellation. Native VAD therefore needs a bridge/protocol change and cannot be delivered solely as renderer changes to an older shell.
- `apps/desktop/src/main/protocol.ts` already permits `'wasm-unsafe-eval'`, local fetches, and serves `.wasm` as `application/wasm`. A local WASM asset therefore fits the current source's CSP. No older packaged binary was checked.

## WebRTC/libfvad WASM pin and API

The [libfvad WASM project](https://github.com/OzymandiasTheGreat/libfvad-wasm) packages the standalone WebRTC VAD. The repository is archived. Use a pinned asset and a small owned adapter instead of importing its JavaScript wrapper: the wrapper allocates for every frame and its byte copy ignores a typed array's byte offset.

Inspected npm tarball: `https://registry.npmjs.org/@ozymandiasthegreat/vad/-/vad-2.0.7.tgz`, metadata at [version 2.0.7](https://registry.npmjs.org/@ozymandiasthegreat/vad/2.0.7).

- Tarball integrity: `sha512-a7MCJ/8ohhyjDFBAktVJsEA9tUwB7Le2+SpKrZp0sFhKyvdFyxZDI6G0PZHCxlFChHvyH+yK7PpKEdov7wEH8g==`
- WASM member: `package/dist/libfvad.wasm`, 15,331 bytes
- WASM SHA-256: `3fadafc9c5c1c3117d0178ae631484c6dabc72e0f8742b95c370cd39f46cf171`
- `WebAssembly.Module.imports()` returned an empty list, so no Emscripten glue or external imports are required
- Relevant exports: `memory`, `fvad_new`, `fvad_reset`, `fvad_free`, `fvad_set_mode`, `fvad_set_sample_rate`, `fvad_process`, `malloc`, `free`, `_initialize`

Allocate a detector, set mode 0–3 and 16 kHz, allocate a reusable frame buffer, copy clamped Float32 samples as signed 16-bit PCM, then call `fvad_process(handle, pointer, sampleCount)`. Valid 16 kHz frame lengths are 160, 320 or 480 samples (10, 20 or 30 ms). A negative return is an error; 0 is non-speech and 1 is speech. Keep incomplete frames across audio callbacks. Higher aggression reduces false positives at the cost of speech recall. Free the frame and detector when the recording ends; use a fresh detector state for each recording. The raw module was compiled and its exports inspected in Bun, but speech classification was left to the parent prototype.

The tarball includes `LICENSE`, `AUTHORS` and `PATENTS`; retain them beside the vendored binary and add its attribution to `scripts/licenses-extra.md` / generated credits. The npm metadata says MIT, but the actual shipped license is BSD-3-Clause with WebRTC and Daniel Pirch copyright notices. Preserve the shipped license, not the metadata label. `PATENTS` carries Google's additional WebRTC patent grant.

## Neural alternatives

[Sherpa VAD docs](https://k2-fsa.github.io/sherpa/onnx/vad/index.html) support Silero and TEN VAD. [Its VAD configuration](https://k2-fsa.github.io/sherpa/onnx/c-api/html/vad.html) supports threshold, minimum speech/silence duration, maximum speech duration and window size. Silero's recommended 16 kHz window is 512 samples; TEN uses 256.

[Silero](https://github.com/snakers4/silero-vad) uses MIT licensing. Its [published quality comparison](https://github.com/snakers4/silero-vad/wiki/Quality-Metrics) includes WebRTC and noise datasets, giving a reason to evaluate neural VAD if music rejection is inadequate. These are author-reported benchmarks, not a measurement of Clowdy's workload. A Silero model must be pinned to exact bytes and shipped locally or included in the existing explicit model-install flow; silently fetching one while dictating conflicts with the brief.

TEN VAD has a modified Apache-2.0 license according to Sherpa's own docs. It adds a model and deserves a separate license/product review, so it is not the minimal choice here. Renderer Silero via ONNX Runtime Web would preserve the bridge but add a new renderer inference runtime plus model assets; this has more integration and bundle cost than the small libfvad probe.

## Segmentation constraints and remaining checks

A detector result alone does not freeze text. The live scheduler needs pre-roll to recover speech onsets, enough hangover to retain final consonants, a pause boundary that becomes immutable after its final decode, and a bounded forced split for long speech. Preserve one in-flight decode and prevent an old answer from overwriting frozen prefixes or another recording. Empty/non-speech input must not be sent to Parakeet repeatedly. A detector load or processing failure should disable provisional transcription for that recording rather than fall back to continuous silence decoding; final transcription remains available.

Parent verification still needs synthetic speech, pause/resume, instrumental music, speech over music, short words, sustained speech across a forced boundary, cancellation and delayed decoder results. Record accepted frames, decode calls, total decoded seconds and text against the previous scheduler under identical input. No detector here guarantees correct classification of all music or separates overlapping speakers.
