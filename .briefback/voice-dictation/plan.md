# Voice dictation in the composer — plan

Task: CLO-705 (stages CLO-706, CLO-707). Research: [research/index.md](research/index.md), [research/prior-art.md](research/prior-art.md).

## Settled

The user authorized the agent to decide; these were decided without asking.

1. **Recognizer:** Sherpa-ONNX (Apache-2.0) with NVIDIA Parakeet TDT 0.6B v3 int8 (CC BY 4.0), 25 European languages, Russian and English included, punctuation and casing. Checked on this Mac before building: model load 1.2 s, a 4.7 s English clip in 165 ms and a Russian one in 152 ms, both transcribed correctly apart from one dropped Russian preposition. Whisper was not needed: Parakeet's quality and speed justify its download.
2. **Model files:** downloaded on first use only when the person presses Download, never bundled. Source `huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8` pinned to revision `ed5d745623472f97cfc2e6c2916ee248798fc5a8`; four files with pinned sizes and SHA-256 (670 MB in total). Staged in a partial folder, each file hashed while it streams, then the folder renamed into place. Stored in `<userData>/speech/models/<id>`, never in a project. Progress, Cancel, Retry and Remove.
3. **Native runtime:** shipped in the shell, not in the OTA bundle and not downloaded at run time. `scripts/speech-runtime.ts` fetches the npm tarballs `sherpa-onnx-node` and `sherpa-onnx-<platform>-<arch>` 2.0.3 at build time, checks their pinned sha512 integrity, and lays them out in `runtime/<target>/speech/node_modules/`. electron-builder ships that as `Resources/speech` (and keeps it out of the daemon's runtime copy). Not a `package.json` dependency, like Bun and ripgrep. All four desktop targets have packages (darwin arm64/x64, win x64/arm64). Adds roughly 35 MB unpacked per macOS architecture and 23 MB on Windows.
4. **Process:** inference runs in an Electron utility process (`dist/main/speechWorker.cjs`), started on the first clip and stopped after 3 idle minutes, so neither the main nor the renderer thread blocks and the DLLs are not held for long on Windows. Cancel during transcription kills the worker. Electron forbids external buffers, so the worker never uses `readWave`; samples arrive over IPC.
5. **Audio path:** the renderer records with `getUserMedia({ audio })` only, collects the clip with `MediaRecorder`, decodes and resamples it to 16 kHz mono with `OfflineAudioContext`, and sends the samples over the checked IPC bridge to main. No temporary audio file is written. Audio never goes to the daemon, an agent or the network, whatever environment the window is connected to. Recordings are at most 300 s; recording stops by itself at the limit and the recording is transcribed. One bridge call takes at most 120 s, so the renderer sends a longer recording as sequential clips cut at quiet points and joins their text once (CLO-721 follow-up). The worker splits each clip at quiet points into pieces of at most 30 s.
6. **Permission:** `restrictPermissions` additionally allows `media` only when every requested media type is `audio`, the frame is the main frame and the URL is on the app origin. Video, screen capture, subframes, other origins and the embedded browser's session (its own handler) stay refused. macOS: `NSMicrophoneUsageDescription` in Info.plist, `com.apple.security.device.audio-input` entitlement, and `systemPreferences.askForMediaAccess('microphone')` before recording.
7. **Composer:** a compact microphone button beside the send controls. States: idle, asking for permission, recording (live level and elapsed time, Stop and Cancel), transcribing (Cancel), error (message, dismiss). Escape cancels. The final text is appended on a new line (no blank line) to the draft of the composer key that started the recording, only if that composer is still mounted for the same key and editable; other text is kept; nothing is sent. Without the bridge (an older shell) or on an unsupported platform the button is absent.
8. **Setup UI:** pressing the microphone without the model opens a popover that says what will be downloaded (name, size, credit, local-only), with Download, a progress bar, Cancel, the error and Retry. Settings has no separate page in this cycle: Remove lives in the same popover once installed (a menu on the button).
9. **Shell boundary:** main, preload and shared change, so this needs a shell release; the renderer feature-detects `window.desktop.speech`, so an OTA bundle on an older shell shows no microphone. `scripts/speech-runtime.ts` joins `SHELL_PATHS`.

## Stages

### Stage 1 — local recognition and microphone lifecycle (CLO-706)

Owner: orchestrator. Paths: `apps/desktop/src/shared/speech.ts`, `src/shared/bridge.ts` (field only), `src/main/speech/**`, `src/main/security.ts`, `src/main/ipc.ts` or `index.ts` registration, `src/preload/index.ts`, `scripts/speech-runtime.ts`, `scripts/build.ts`, `scripts/dev.ts`, `scripts/main-bundle.ts`, `scripts/publish-ota.ts` (`SHELL_PATHS`), `electron-builder.ts`, `build/entitlements*.plist`, `scripts/licenses-extra.md`.

Checks: unit tests for the permission rule, the catalog and installer (hash mismatch, cancel, atomic rename, size check), the chunker and the state parser; the real worker transcribing synthetic RU and EN clips through the built `speechWorker.cjs` under Electron.

- [x] Contract `src/shared/speech.ts` and `DesktopBridge.speech`
- [x] Runtime layout script, build and dev hooks, electron-builder resources, entitlements and Info.plist
- [x] Model catalog and installer with progress and cancel
- [x] Utility-process worker and service, IPC and preload
- [x] Permission rule and microphone access
- [x] Tests and a real recognition smoke

Complete: `92da41d85` feat(desktop): add local speech recognition runtime. Reviewed by an independent thread (5 defects fixed before the commit). Checked: 97 unit tests; `scripts/check-speech.ts` (built worker in an Electron utility process: EN and RU clips correct apart from one dropped Russian preposition, a 36 s clip split and joined, cancel); `bun run package` (unpacked arm64: `Resources/speech`, worker in the ASAR, `NSMicrophoneUsageDescription`, audio-input entitlement on the app and its helper).

### Stage 2 — composer controls (CLO-707), depends on the contract only

Owner: the composer thread. Paths: `apps/desktop/src/renderer/**`; `packages/components` only if a shared component needs extending.

Checks: unit tests for the recorder's resampling and level, the dictation controller's states and cancellation, insertion into the same key only, nothing sent; a fixture screenshot of each state.

- [x] Recorder and dictation controller
- [x] Microphone button, recording strip, setup popover
- [x] Insertion and stale-result rules, tests, screenshots

Built by the composer thread; reviewed by an independent thread (1 defect fixed: the microphone stayed on while the window was hidden; now cancelled on `visibilitychange`). After the review the orchestrator fixed two keyboard gaps: focus moves to Dismiss when a transcription fails, and Escape dismisses the error (the first Escape closes Dismiss's tooltip, as every design-system tooltip does). Complete: `50dfc9a67` feat(desktop): integrate voice dictation in composer.

### Review

Done: main side (5 defects fixed before `92da41d85`), composer side (1 defect fixed, 2 keyboard gaps fixed after).

### Final checks (HEAD `06d2184f0` with the uncommitted composer work)

- `bunx vitest run src/renderer/features/chats/dictation src/main/speech src/shared/speech.test.ts src/main/security.test.ts src/main/ipc.test.ts scripts/speech-runtime.test.ts`: 13 files, 158 tests, exit 0.
- `bun run typecheck`: only the base commit's error in `src/renderer/features/tasks/TasksHeader.tsx`.
- `bunx biome check` on every dictation file: exit 0.
- `bun scripts/check-dictation.ts` (isolated hidden Electron, Chromium fake capture device playing a WAV, real recorder, preload, service, worker and model, fixture page without a daemon): English with a prefilled draft ends as `Context Please refactor the composer component and add a unit test for the dictation store.`, Russian as `Привет, исправь, пожалуйста, ошибку функции загрузки модели.`, meter peak 0.86 to 0.88, both exit 0; the draft keeps the text, so nothing was sent.
- Fixture screenshots of every state: `/tmp/dictation-shots/` (composer thread).

## Open for the user

- Remove model is reachable only by right-click or the context-menu key on the microphone, with no confirmation. A Settings row could make it findable.
- A shell release is needed (main, preload, entitlements and the recognizer are the shell's); the version was not raised.
- Mixed Russian speech with English terms comes out transliterated.

## Not verified

Developer ID signing with the hardened runtime and notarization; the macOS microphone prompt (the checks answer granted); a real input device; Windows (DLL loading, the Remove wait); Intel Macs; VoiceOver; minimizing the real window (the hide rule is tested with a fake event).
