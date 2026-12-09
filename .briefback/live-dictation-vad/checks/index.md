# Live dictation VAD verification

CLO-722, 2026-12-09. Base revision `059b5f461f76ce3bf57452500b6bed2dc143d14c`, with the uncommitted native VAD and renderer changes in this worktree. No commits, release version changes, microphone access or running application access.

## Real Parakeet comparison

Ran `bun /tmp/clowdy-vad-probe/asr.ts` (exit 0) against the installed Parakeet int8 model and shipped Sherpa addon on macOS arm64. The portable reproduction is [asr.ts](asr.ts): run from repository root with installed model folder and synthetic 16 kHz PCM16 mono WAV as arguments. Make the fixture with `say -v Samantha -o /tmp/short.aiff 'The local speech detector keeps completed phrases stable'` and `afconvert -f WAVE -d LEI16@16000 -c 1 /tmp/short.aiff /tmp/short.wav`.

The fixture repeats that phrase with an eight-second gap and two seconds trailing silence. Instrumental variant fills the gap with an amplitude-modulated 220/330/440 Hz chord; mixed variant also overlays a quiet 220 Hz tone on speech. No downloaded recordings. Results: [asr-results.jsonl](asr-results.jsonl).

| Fixture | Prior / Silero calls | Prior / Silero decoded audio seconds | Prior / Silero decode wall time ms |
| --- | --- | --- | --- |
| Silence gap | 17 / 8 | 128.94 / 20.00 | 5262 / 725 |
| Instrumental gap | 16 / 8 | 123.90 / 20.00 | 3669 / 705 |
| Tone behind speech and instrumental gap | 17 / 8 | 128.94 / 20.00 | 3934 / 752 |

Silero preview froze first phrase at 4.096 s and resumed phrase at 15.872 s. Silence and instrumental gap variants recognized both complete phrases correctly. The mixed variant recognized the first ending as “completed phrasable” and the second correctly; this is a real residual ASR error, not corrected by the detector. Prior previews lost words or truncated endings in these fixtures. Final full recording behavior remains unchanged in production; this experiment compares previews only.

Measurement runs the real native Parakeet inference in Bun, not Electron IPC. A fixed 512ms observation tick with minimum one second of new speech audio compares scheduler requests; it does not simulate production's adaptive decode rest. First baseline includes cold recognizer load, so wall-time difference is indicative; call count and decoded duration are the stronger evidence. This is not a CPU profiler. Detector timings/classification are recorded separately in [../checks-vad.md](../checks-vad.md).

## Choice and limits

A 15 KB renderer WebRTC/libfvad prototype was rejected: a repeated-speech fixture separated by synthetic instrumental chord caused 41 decodes versus 42 before VAD. Silence reduced that fixture to 33 calls but music remained speech. No WebRTC asset or production dependency is retained.

The parent approved native Silero after this measurement. The new optional bridge and bundled model require a new shell release. Older shells keep the existing bounded preview behavior, including its music limitation; final dictation still works. Do not describe an OTA renderer update alone as fixing music on old shells.

Synthetic chord and seeded noise do not represent all real music. Singing, other speakers and simultaneous speech cannot reliably be separated from the person dictating. Physical microphone, permission prompt, packaged signing, Windows, Intel Mac and real-world music remain unverified. Full suite was not run, as requested.

## Integrated verification and review

[Native checks](native.md) record 34 focused tests, scripts typecheck, scoped lint, temporary bundle and real Electron utility-process smoke (all exit 0), plus regenerated license credits. [Independent review](review.md) records final desktop `bun run typecheck`, 63 renderer/settings tests, 17 native IPC/session tests, scoped lint and `git diff --check` (all exit 0). Counts overlap and must not be added together. Review fixed failed-preview session cleanup, malformed-response handling, forced quiet-place window cuts, detection catch-up after slow decoding and the ASAR asset path. These do not change the short-fixture ASR comparison above; the benchmark does not measure catch-up cadence.

Implementation is ready for parent integration/review. No commit or release was made. Recommend shipping the bundled native Silero path in the next shell release; retain the optional-method fallback for existing shells until then.
