# Independent review of CLO-722

Reviewed the uncommitted renderer and native VAD changes over `059b5f461f76ce3bf57452500b6bed2dc143d14c` on 2026-12-09. The review covered `liveTranscript.ts`, `dictationStore.ts`, their tests, `SpeechBridge`, preload, speech IPC, `VoiceActivityService`, the native detector and worker, `createSpeechService`, main bundling, and Electron resource packaging.

The reviewed implementation passes the focused checks below. No unresolved correctness defect was found in these surfaces. This is not packaged-shell acceptance.

## Fixes made during review

- A failed live detector or recognizer now releases the VAD session and clears the failed preview. Final full-recording recognition still runs on Stop
- Invalid detector reply lengths or non-boolean decisions disable the preview and release its session
- Long uninterrupted speech retains the existing quiet-place search when forcing a bounded window split, reducing the chance of cutting inside a word
- Detection catches up with already captured audio before another preview decode begins. Otherwise a slow recognizer could consume audio more slowly than recording produces it and keep live text increasingly behind
- The Settings test bridge preserves optional keys, so existing-shell mocks remain valid
- The native implementer fixed a packaging defect found in review: Sherpa cannot open model files inside `app.asar`. Both platform packages now copy the model and notices to external `Resources/speech/vad`, and packaged main resolves that filesystem path

The existing rolling-preview tests cover old shells. Added store scenarios cover cancellation while detection is pending, detector failure followed by successful final recognition, and catching up detection before preview decoding. These are distinct lifecycle outcomes absent from the previous tests. Segmentation tests cover silence, phrase freezing, resumed speech, bounded windows, and reordered decisions.

## Checks observed

From `apps/desktop`:

- `bun run typecheck`: exit 0, renderer/main and scripts TypeScript checks passed

- `bunx vitest run src/renderer/features/settings/DictationPage.test.tsx src/renderer/features/chats/dictation/liveTranscript.test.ts src/renderer/features/chats/dictation/dictationStore.test.ts`: exit 0, 3 files and 63 tests passed
- `bunx vitest run src/main/speech/voiceService.test.ts src/main/speech/ipc.test.ts`: exit 0, 2 files and 17 tests passed

From the repository root:

- Biome checks of the five renderer and Settings files: exit 0. The final two changed store files were checked again after the catch-up fix, also exit 0
- `git diff --check`: exit 0 at review time

## Isolation and limits

VAD state lives in a separate utility process per recording, with at most two sessions. IPC validates trusted sender, recording ID, finite audio values, maximum batch size, and frame alignment. Main keys sessions by sender and recording, rejects concurrent batches, and removes the map entry before killing a closed worker. Renderer ignores callbacks after a recording ends. VAD cancellation does not kill the ASR worker or change final-recording ownership.

No physical microphone, running application, full suite, packaged installer, or Windows runtime was exercised by this reviewer. The parent owns real-model audio measurements and integrated checks. Native resource paths and packaging configuration were inspected, not tested in an installer. The optional bridge preserves the old-shell rolling preview; the VAD improvement requires a shell release. No commit or release was created.
