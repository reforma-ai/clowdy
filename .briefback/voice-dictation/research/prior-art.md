# Prior art and recognition options

## Reforma

Research exists at `/Users/bionic/WORK/Reforma/reforma/.briefback/voice-dictation/research/`:
- `index.md` — map, 2026-11-01
- `report.md` — UX, architecture, constraints, comparison and backlog
- `landscape.md` — official sources and evaluation methodology
- `current-chat.md` — Reforma composer and backend audit

The recommendation there was a completed recording (up to 120 seconds) followed by cloud file transcription, editable draft insertion, and manual Send. The initial candidate was OpenAI GPT-Transcribe, with Deepgram and AssemblyAI as comparable alternatives. This fits a browser-based product, not necessarily the local-first desktop application. Do keep its separate recording/transcription state, ephemeral audio storage, permissions/error handling and mixed Russian/English evaluation. The report explicitly lacks a live comparative test.

## Orca

Inspected `/Applications/Orca.app/Contents/Resources/app.asar` using read-only ASAR API:
- `out/renderer/assets/DictationController-okX8hN2L.js`: separate dictation controller; `dictation-insertion-target-DFJeaA6C.js`: insertion target; `microphone-devices-DrAVeutN.js`: mic-device handling.
- `out/main/stt-worker.js`: worker thread uses on-device Sherpa-ONNX, resamples to model sample rate, supports both online recognizers and offline buffers split into manageable chunks; posts partial/final and error messages.
- `out/main/index.js`: model catalog with immutable upstream Hugging Face file revisions, byte sizes and SHA-256 digests. Recommended offline model is Parakeet TDT v3 INT8, about 671 MB across encoder, decoder, joiner and tokens. English-only v2 and several language-specific streaming models are offered; Whisper tiny is broadly multilingual, and SenseVoice targets Chinese, English, Japanese, Korean and Cantonese. OpenAI GPT-4o transcription options explicitly require an API key.
- `out/shared/speech-recognizer-package.js`: platform/architecture-specific native addon package names. `out/cli/runtime/serve-speech-recognizer.js`: Linux/Mac daemon shares native addon from the app; Windows server does not use a long-lived addon because loaded DLLs prevent app update replacement. Desktop can avoid that issue by keeping inference in a short-lived isolated process.
- `out/shared/rpc-contract/speech-params.js`: 16 kHz signed-16-bit PCM, bounded chunks, sequence and reconnect rules for mobile remote-host dictation. Clowdy desktop does not need that network protocol.
- `out/shared/dictation-transcript-spacing.js`: context-aware joining of final segments, avoiding unwanted spaces around punctuation/CJK.
- `/Applications/Orca.app/Contents/Resources/node_modules/sherpa-onnx-darwin-arm64`: actual native package exists on this machine.

Use the architecture as inspiration; do not copy implementation or visual assets from the compiled program.

## BB

Inspected `/Users/bionic/Downloads/bb.app/Contents/Resources/app.asar`:
- `node_modules/bb-app/app/dist/assets/MicrophonePreferences-C5shgue-.js`: live microphone preview, device selection, default/fallback device, silence feedback, permission errors, cleanup.
- `node_modules/bb-app/host-daemon/dist/bb-chunks/voice-23UDKKNZ.js`: CLI for completed audio-file transcription using configured voice service.
- `node_modules/bb-app/app/dist/assets/plugin-frontend-BkSXteC8.js`: audio/webm capture reference.
- `node_modules/bb-app/server/dist/builtin-plugins/provider-codex/dist/host.js`: references both a private ChatGPT backend transcription endpoint and the public OpenAI audio transcription endpoint. The presence of the former is evidence of a BB implementation path, not evidence of a supported public API or an entitlement.

## Model and runtime assessment

| Option | Fit | Tradeoff |
| --- | --- | --- |
| Sherpa-ONNX with Parakeet TDT 0.6b v3 int8 | Recommended for serious RU/EN offline dictation. Native CPU recognition, punctuation and casing, 25 European languages including Russian, English, German, Portuguese and Spanish. | Approximately 671 MB first-time model download; native addon or executable distribution, packaging and memory overhead. Not guaranteed to handle mixed-language developer terminology well without testing. |
| Whisper base/tiny (native Sherpa-ONNX or whisper.cpp) | Smaller download, broad multilingual coverage, offline. | Tiny trades quality for size; base is a sensible alternative if first-use size is more important. Benchmark mixed language and technical terms. |
| Transformers.js + quantized Whisper via local WASM/WebGPU or Node | Less native packaging burden if runtime uses WASM; supports CPU fallback. | Separate worker, cache provenance, runtime/CSP and accelerator fallback must be handled. Renderer must not receive unrestricted network or filesystem access. |
| OS speech recognition or browser Web Speech | Low dependency footprint. | Platform-specific availability; browser speech can be cloud-backed and cannot be advertised as always local. |
| OpenAI public transcription API | Clear optional future cloud adapter, supports completed recordings and multilingual hints. | Requires an API project key and entitlement; API billing is generally separate. Explicit user consent/configuration required before transmitting audio. |

Default: an explicitly downloaded local model processed in an isolated device-local worker or short-lived process. Use a fixed version/hash manifest, atomic installation, progress/cancel/retry, and delete temporary audio after completion/failure. Model files are retained in app data, never in a project, and not bundled into the shell by default. A small first-use model is acceptable if its multilingual quality limitations are documented; a larger quality model can follow. Prevent background microphone activation. Recommend avoiding live partial insertion initially: completed clips produce a single edit without racing ordinary typing. Limit capture to a documented duration (Reforma proposed 120 seconds).

## Current official sources (checked 2026-12-09)

- [NVIDIA Parakeet v3 model card](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3): supported languages and CC BY 4.0 model license; distribute attribution if shipping weights or conversion.
- [Sherpa-ONNX native API](https://k2-fsa.github.io/sherpa/onnx/c-api/html/) — native online and offline recognizers, including Parakeet and Whisper.
- [Sherpa-ONNX Node API](https://k2-fsa.github.io/sherpa/onnx/x-asr/javascript-api.html) — native package integration examples.
- [Transformers.js Node audio guide](https://github.com/huggingface/transformers.js/blob/main/packages/transformers/docs/source/guides/node-audio-processing.md) — local Whisper pipeline.
- [OpenAI transcription workflow](https://developers.openai.com/api/docs/guides/transcription) — recommends GPT-Transcribe for file/bounded input; GPT-Live-Transcribe for realtime.
- [OpenAI transcription endpoint](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create) — public endpoint with bearer project API key.
- [ChatGPT Plus billing](https://help.openai.com/en/articles/6950777-what-is-chatgpt-plus) — API use billed independently.
- [Eligible subscription API credits benefit](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions) — some subscriptions may qualify for a platform API credit benefit with separate setup; not evidence that Codex credentials directly authorize public transcription.

Conclusion: a subscription-compatible official STT authorization flow was not found. Do not build on or test the private route detected in BB. If an eligible API credit benefit exists for the user, they can configure the public API separately as an optional future adapter. Actual access and model quality remain untested.
