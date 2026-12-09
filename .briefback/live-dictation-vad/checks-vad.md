# Native Silero detector measurements

CLO-722, 2026-12-09. The real bundled Silero v5.1 ONNX model and real Sherpa-ONNX 2.0.3 Darwin arm64 addon were exercised through `createVoiceDetector`, without an app window or microphone. These measurements test classification, not transcription accuracy or the final live scheduler.

## Tested inputs and configuration

Base revision: `059b5f461f76ce3bf57452500b6bed2dc143d14c`; relevant uncommitted implementation: `apps/desktop/src/main/speech/voiceDetector.ts`, SHA-256 `8fbd955c4173a467e8178140c383e6aade1fbd3e23ab1668b303320b6ab89f73`. Model: `apps/desktop/src/main/speech/vad/silero_vad.onnx`, SHA-256 `2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f`, pinned upstream Silero v5.1 commit `84768cefdf5a3852400e9d8237f7315d14b64a08`.

Threshold 0.5, 512-sample windows at 16 kHz, minimum speech and silence durations 32 ms, maximum speech duration 15 s, one CPU inference thread. Each scenario creates a fresh detector and feeds padded whole frames. Completed native segments are drained by the production wrapper. Environment: Bun, Darwin arm64; Bun reports Node compatibility version v26.3.0. No other workload was controlled, so the timings are indicative.

Synthetic speech fixtures already present locally:

- `/tmp/clowdy-live-speech/en.wav`: mono PCM16, 16 kHz, 15.342375 s, SHA-256 `249db2767ef6988b2e73a082fcd4a7f8c9433574ecd198dfe4c272d07ebdaffb`
- `/tmp/clowdy-live-speech/ru.wav`: same format, 16.9903125 s, SHA-256 `d934df74b4474e522ea5514ce55035d4b31e71e60e1df64c42ba0974cdcea599`

Instrumental input was generated locally: four alternating triads (C major, A minor, F major, G major), two seconds per chord, four harmonics weighted by inverse harmonic squared, staggered half-second exponential envelopes, gain 0.07 per summed oscillator. White noise used an LCG seeded at 12345, amplitude ±0.08. Speech-over-music adds the fixture's original PCM values to that instrumental signal. Concurrent speech sums the English and Russian fixtures at gain 0.7 each; it does not simulate room acoustics.

Command: `bun /tmp/clowdy-vad-research/measure.ts > /tmp/clowdy-vad-research/measure-final.json` exited 0. Reproduction script SHA-256: `78668f0e3759cfbba4c59d5a785cefaacf194cac16f15243fe019afdc697c949`. Temporary script and raw output remain at those paths; the table below preserves the relevant results.

## Observed classification

Speech scenarios include two seconds of leading background and three seconds of trailing background. The pause/resume scenario contains English, five seconds of silence, then Russian. Fractions include that padding; they are not speech recall metrics because individual phonemes have no ground-truth annotation.

| Input | Duration (s) | Voiced / total frames | Voiced fraction | Load (ms) | Process (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Silence | 20 | 0 / 625 | 0 | 26.87 | 60.27 |
| Instrumental chords | 20 | 0 / 625 | 0 | 26.81 | 59.49 |
| White noise | 20 | 0 / 625 | 0 | 27.61 | 59.74 |
| English | 20.342 | 449 / 636 | 0.7060 | 28.47 | 67.66 |
| Russian | 21.990 | 487 / 688 | 0.7078 | 26.54 | 68.49 |
| English over music | 20.342 | 446 / 636 | 0.7013 | 29.72 | 62.21 |
| Russian over music | 21.990 | 497 / 688 | 0.7224 | 28.89 | 67.81 |
| English, pause, Russian | 42.333 | 935 / 1323 | 0.7067 | 28.33 | 131.36 |
| Concurrent English and Russian | 21.990 | 527 / 688 | 0.7660 | 44.90 | 72.68 |

The first pass through the same first eight scenarios produced identical voiced frame counts; load times were 30.61–49.76 ms and processing times 62.57–135.43 ms. A 20-second non-speech input cost about 60–66 ms of inference, roughly 0.3% of one core's real-time budget, excluding IPC and scheduling.

English flags first turned on at 2.112 s and last turned off at 17.248 s. Russian first turned on at 2.176 s and last turned off at 18.912 s. These are delays of 112 and 176 ms from fixture insertion, not from a manually annotated speech onset. English and Russian over music first turned on at 2.080 s. Pre-roll of at least 200 ms is justified by these fixtures; longer pre-roll provides margin for quieter words.

There were short internal flag gaps: English up to 192 ms and Russian up to 224 ms. Raw flags must therefore not directly close phrases; the scheduler needs additional hangover. The final flag ended 94 ms before the English WAV boundary and 78 ms before the Russian WAV boundary. Those WAVs can contain trailing silence, so this does not establish clipped speech; preserve a tail margin rather than cutting at the raw flag boundary.

In pause/resume, the last English flag ended at 17.248 s and the first resumed Russian flag began at 22.528 s (Russian inserted at 22.342375 s). No flags occurred inside the intervening pause. Concurrent speech formed one continuous detected interval from 2.112 to 18.976 s: the detector sees speech, not the intended speaker.

## Recommendation and limits

Use native Silero for the approved implementation. It rejected all tested instrumental/noise frames while retaining similar English and Russian detection with and without the generated music. The parent reported that its WebRTC prototype falsely accepted chord music; this benchmark did not independently reproduce that baseline.

This is a narrow synthetic classifier check. It does not establish recognition accuracy, decode-count reduction in the integrated scheduler, performance in a packaged utility process, other platforms, real recorded instruments, vocals, room reverberation, quiet or accented human speech, or competing-speaker transcription. No network audio, physical microphone or running application was used. The raw classifier does not freeze text; immutable segment handling and cancellation remain the scheduler's responsibility.
