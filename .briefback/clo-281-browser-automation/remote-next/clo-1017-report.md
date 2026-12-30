# CLO-1017 hosted stream client

Uncommitted implementation in the shared `kachurun/devices` checkout. Working chat linked to CLO-1017. No protocol/backend/capture, SidePanel, DeviceBrowserPage, native BrowserTab, preload or desktop-main edits.

## Changed files

- `packages/app/src/daemon/{hostedBrowserStream.ts,hostedBrowserStream.test.ts}`: validated versioned WebSocket attach, bearer subprotocol, one render-acknowledged frame, independent bounded controls, 15 second initial attach deadline, only initial diagnosed 401 refresh, no accepted-connection replay/reconnect
- `packages/app/src/daemon/{channelConfig.ts,httpTransport.ts,transport.ts,registry.ts}`: optional stream primitive and explicit capability propagation from workspace operation advertisements, generation invalidation on auth/address/close
- `packages/app/src/features/browser/{HostedBrowserPage.tsx,HostedBrowserPage.test.tsx,hostedStreamViewer.ts,hostedStreamViewer.test.ts}`: existing toolbar/viewer uses streams only with advertised support, old HTTP polling otherwise; Blob URLs revoked; ack only current image load; displayed revision pointer input; one delayed action with scroll coalescing; retained identity (no image bytes) bounded eight per transport/60 seconds, scoped generation/project/folder/worktree; hide unmount detaches and explicit close releases via HTTP

## Hooks and limits

Coordinator must register and advertise hosted-browser-stream through the existing owner-only versioned relay as described in CLO-1016 report. Client uses the settled GET `/v1/projects/:projectId/browser-preview/stream?sessionId=<uuid>&version=1` and published subprotocol. Registry consumes `binding.capabilities.operations`; no guessing or HTTP fallback on established stream/auth errors. Local transport remains polling unless explicitly configured with the implemented operation. No SidePanel hook needed for its current unmount-on-hide behavior. A future caller that hides without unmounting needs an explicit visibility lifecycle hook.

Wire still lacks independent Auto content width/height, favicon bytes or authorized favicon URL, and keyboard/text actions. Auto remains existing 800x600; emulation/history/Back remain supported. Do not fetch favicon on client or invent input actions; these require protocol and capture work coordinated after active review. End-to-end relay revocation, real Chromium, decoder latency/bandwidth, idle retirement/recovery and live cloud remain coordinator verification, not claimed by fixtures.

## Verification

App typecheck exit 0 after correcting the new test's capability fixture. Ten changed source/test files Biome clean; final test fixture was formatted by its author. Focused transport/parity/registry/channel tests passed 29 before the extra deadline test; final socket suite passed 6/6. Viewer and lifecycle suites passed 23/23. Combined final focused suite result is recorded on task.

Visual report and six inspected screenshots: [archived visual report](https://github.com/reforma-ai/clowdy/blob/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/clo-281-browser-automation/remote-next/visual-clo1017/README.md). Actual hosted component rendered at 650 and 320 CSS pixels in disposable hidden Electron, synthetic transport, covering stream/legacy/error/install/loading. Verified real Blob load acknowledgement, normalized click with revision zero, same-session hide/remount without HTTP reopen/close. Fixture listener PID 23184 stopped. Root also inspected narrow stream screenshot; existing toolbar fits. No live app/device touched. Fixture helpers are evidence only, not production runtime.

Relevant checked source SHA-256:

```text
b9a5846609913ad0ad639c64ccca7cbe7a9a80ffc3536b5f03121b12eac76043 HostedBrowserPage.tsx
e9c571712f82cf3a647e1450656ace701e73e37d06183f32edff84baecb7b9aa hostedStreamViewer.ts
adf8deea63b2abdd9870361f17e0ac83a3018f957ec4fdabe8ec705a7760b761 daemon/hostedBrowserStream.ts
```

Parent retains integrated relay verification and independent review. No commits, pushes, PRs or deployment.

## Real relay continuation

Actual HostedBrowserPage + HttpTransport now verified through disposable enrolled backend/worker and sandboxed Chromium156. Detailed setup, inspected screenshots, interaction/recovery logs and limits: [archived README.md](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/real-ui-clo1017/README.md). Stream click-to-address/frame samples 85.6–147.5 ms versus legacy350ms sample444.3 ms; not a distribution or exact paint benchmark. Hide/return reused session without HTTP reopen/close. Forced real HTTP session close preserved latest /next address; explicit Reload opened that address and rendered again. No auto reopen.

Focused expiry fixes in the same four viewer/source test files preserve the latest confirmed address and reject stale attachment callbacks, input, retry and HTTP close across auth generation changes. Final focused viewer command passed25 tests exit0, app typecheck exit0, four-file Biome exit0. Source SHA256: HostedBrowserPage.tsx16aae813b019dad77fa70c2e0104630a3d32891699af8f36505d8e676ce59ad1; hostedStreamViewer.ts466d91938d42cf7daad3d219fd6e31495f1f6ff8961910b93f08bd0f609ee732.

Compatible shared usability proposal: `hosted-usability-contract.md`. No shared edits applied. Coordinator must approve/schedule explicit next version for effective Auto dimensions, bounded text/key input and device-fetched raster icon. Current Auto remains800×600; keyboard/text unsupported. Real proof resources are disposable and stopped by their owner; no Docker1/2 modifications.

Additional real UI switch proof: actual second project in same enrollment showed blank New tab after stream detach; stale old-image click/load sent no controls/open/close. Returning original reattached same session, one HTTP open total. Actual HttpTransport generation invalidation cleared image, retained address and rejected old-image events. See [archived switch.log](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/real-ui-clo1017/switch.log) and its README for screenshots and cleanup.
