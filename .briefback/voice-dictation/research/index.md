# Local voice dictation — research

Task: CLO-705. Research snapshot: 2026-12-09.

## Takeaway

Use explicit start/stop microphone capture, a measured waveform and elapsed time, cancel during capture or transcription, and append the final text to the same conversation's editable draft. Never send the draft automatically. Prefer an on-device multilingual recognizer; there is no need to involve a remote execution daemon or agent subscription. A first-use download is a separate, visible operation.

Reforma studied the same record-and-edit interaction and chose a cloud-first web architecture. Orca demonstrates a more suitable desktop-native architecture with downloadable local models and a worker. BB uses its configured voice service, including an undocumented ChatGPT backend route. Do not adopt that route as a supported subscription integration. See [Prior art and model options](prior-art.md) for evidence, sources and tradeoffs.

## Clowdy integration map

- `apps/desktop/src/renderer/features/chats/Composer.tsx` — shared composer for draft and existing chats, with a draft `key`, `currentDoc()`, `edit()`, and separate send actions; add dictation near the existing action controls.
- `packages/components/src/RichInput/types.ts` — `RichInputHandle.appendText`; `packages/components/src/RichInput/composerDoc.ts` — `appendTextToDoc`. Reuse existing rich document semantics rather than overwriting the draft. A completed result must apply only when the recording still belongs to the same key and an editable draft. Resolve the latest text at completion, not the text captured when recording began.
- `apps/desktop/src/main/security.ts` — `restrictPermissions` currently rejects all capture requests. Add strictly trusted app-origin, top-level audio-only permission; reject video and all untrusted origins/frames. Confirm both permission handlers and macOS packaged microphone usage description/entitlements.
- `apps/desktop/src/main/protocol.ts` — existing app-origin CSP, including local/blob media. Keep network policy stable; use main process model downloads (not a broad renderer CSP exception).
- `apps/desktop/electron-builder.ts`, `apps/desktop/build/` — packaging and permissions. Native runtime files must be appropriate for each target architecture and shell/OTA boundary.
- `apps/desktop/src/shared/`, `apps/desktop/src/preload/`, `apps/desktop/src/main/` — typed IPC boundary for device-local speech capability and model state, not a daemon command, particularly if the user's agent runs on another machine.

## Verification gaps

No model download, live microphone, or actual recognition latency/accuracy test was conducted in this research. Packaged macOS and Windows permissions/runtime and supported architecture must be checked in implementation. Use a RU/EN technical test corpus and observe model first-run time, retained draft text, no automatic submission, cancellation and stale-result handling. A real model recognition smoke test can use synthetic speech or a consented recording; a fixture alone is insufficient to claim recognizer quality.

No BB or Orca source checkout was located in the inspected project/workspace directories; the findings are from their installed compiled app bundles, not a source fork. No undocumented cloud endpoint was called, and no account credentials were inspected.
