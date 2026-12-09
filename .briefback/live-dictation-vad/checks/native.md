# Native Silero bridge checks

Task: CLO-722. Revision: `059b5f461f76ce3bf57452500b6bed2dc143d14c` plus uncommitted native changes below, tested on macOS arm64, 2026-12-09. No commits, release version changes, publication, physical microphone, running app or full test suite.

## Scope

- `src/main/speech/voiceDetector.ts`: Sherpa's Silero detector, 512-sample chronological frames, one CPU thread, threshold 0.5, 32ms native onset/offset; renderer supplies the phrase hangover and pre-roll
- `voiceWorker.ts`, `voiceService.ts`: separate utility process per recording, independent of ASR; maximum two sessions globally; one pending batch per session; 10s request timeout, 30s idle cleanup; close/dispose rejects pending work and terminates only VAD
- `index.ts`, `ipc.ts`, `service.ts`, shared speech contract and preload: optional old-shell-compatible methods; trusted sender checks, recording ids, finite float batches of at most 16384 samples in multiples of 512; sessions scoped by WebContents id and destroyed on renderer exit/destruction
- `scripts/main-bundle.ts`, `electron-builder.ts`: worker bundle, SHA-256 verification of vendored model, copying model/license/source; packaged native model lives outside ASAR at `Resources/speech/vad`. Model excluded from ASAR to avoid a duplicate copy
- `vad/`: unchanged Silero v5.1 model and MIT license pinned to commit `84768cefdf5a3852400e9d8237f7315d14b64a08`, 2,327,524 bytes, SHA-256 `2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f`
- License credit in `scripts/licenses-extra.md` and regenerated `THIRD-PARTY-LICENSES.md`

Paths in Scope are relative to `apps/desktop` unless prefixed with `scripts/licenses` or `THIRD`.

## Observed checks

- `clowdy with-lock tests -- bunx vitest run apps/desktop/src/main/speech/ipc.test.ts apps/desktop/src/main/speech/service.test.ts apps/desktop/src/main/speech/voiceService.test.ts`: exit 0, 34 passed. Added IPC bounded/partial/nonfinite audio checks, per-owner routing, and separate service tests for window isolation, overlapping batch rejection, session limit, closure and stalled-worker timeout. Existing IPC and ASR service tests remain passing. No earlier test exercised independent VAD session lifetime, hence the new suite
- `bunx tsc --noEmit --pretty false -p apps/desktop/scripts`: exit 0
- `bunx biome check` on the 12 changed native/shared/preload/build/config TS files: exit 0
- `buildMain('/tmp/clowdy-vad-native-build')` through Bun: exit 0, built the real `voiceWorker.cjs` and copied the pinned model with integrity validation
- Isolated Electron utility-process smoke through `/tmp/clowdy-vad-native-smoke.cjs`: exit 0. Electron launched with an isolated `/tmp` profile, no BrowserWindow; actual bundled VAD worker loaded actual Sherpa addon and model, processed 16384 zero samples then 512 more in the same session. Returned 32 false decisions and then one false decision. This verifies no forbidden external-buffer API is used. First harness attempt incorrectly required Electron's npm path instead of its builtin and failed before worker start; corrected to `require('electron')`, stopped that test process and reran successfully
- `./clowdy licenses`: exit 0, 419 packages; existing unrelated warning: `khroma@2.1.0 declares no license`
- Initial desktop TypeScript check reported the settings test's `Record<keyof SpeechBridge, Mock>` requiring new optional methods. Parent owns its fixture update and final integrated renderer check

## Limits

Packaged installer, signing, Windows, Intel Mac and shell upgrade were not run. The packaged asset path was reviewed and corrected to avoid native ONNX reads inside ASAR, but not exercised in an installer. A new shell release is required to expose native VAD; do not publish an OTA-only claim of VAD availability on older shells. Older shells preserve the prior rolling preview and full-recording transcription. Native utility smoke checks silence and frame transport; real speech/music and ASR accuracy are recorded by the parent in `index.md`. Silero detects vocal activity and cannot reliably attribute a speaker or reject music containing vocals.
