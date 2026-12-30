# CLO-1017 focused keyboard

Uncommitted after runtime f9789bcfa. Exact changes: app HostedBrowserPage.tsx, hostedStreamViewer.ts and their tests; protocol hostedBrowser.ts/test; daemon http/routes.ts and test/hosted-browser.test.ts. No runtime/grant/registry/native/global shortcut edits; Auto/favicon/recent-address preserved.

Successful stream=1 HTTP open alone advertises validated optional keyboard:true. No extra request/probe or legacy body change. Absent marker keeps pointer stream usable and page textarea disabled/aria-disabled. Marker retained only for same established session/generation.

Page-scoped invisible textarea focuses only after explicit preview interaction; no global/address/terminal capture. Native scoped composition commit, Unicode and browser paste input send text batches; finite editing keydown sends key operations. Meta/Alt combinations pass through; supported Ctrl/Shift editing combinations remain scoped. No clipboard read API.

Unicode-safe1024 UTF16 batches,32 operations/8192 totaltextunits bounded FIFO shared with focus clicks preserves ordering. Independent acknowledgements continue. LastACK metadata admits typing during same-revision image decode; revision/nav/resize/disconnect/scope changes retire queues. Non-ok/ambiguous input never retries/replays.

Checks:36 app viewer/helper tests,1 advertisement route test,6 schema tests pass; app/daemon/protocol types0; scopedBiome clean. Independent review found two races (focusclick overtaken, decode-time text loss); both fixed/regression covered and re-review passed. Actual relay proof/screenshots: [archived README.md](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/keyboard-relay/README.md).

Limits: finite runtime editing keys, not arbitrary shortcuts. DOM composition/paste events are tested, not native OS IME/clipboard integration. Absent-marker models oldworker; no historical binary run. No full suite/commits/live app/devices.

## Transient input recovery integration fix

Follow-up requested on7f0190a37. Changed exactly HostedBrowserPage.tsx, hostedStreamViewer.ts and their existing tests. Validated runtime support is now separate from a temporary input-disarmed flag. Non-ok controls and FIFO/text overflow discard pending keyboard/focus-click and pointer input, disarm/blur the page and clear local composition state. They do not remove keyboard capability from the established session. Only a fresh admitted explicit page click re-arms input; no queued text retries. Actual failure/absent marker/identity and aborted viewer checks retain existing invalidation behavior.

Extended existing helper regressions for conflict and overflow with queued text, fresh click and successful new text; extended actual component interaction test to assert blur, capability still enabled, unfocused text ignored, fresh click focus and new text.36 focused app tests pass exit0; final app typecheck exit0; four-file scoped Biome exit0. No new tests duplicate previous fixture setup.

Reused prior keyboard-relay screenshots/E2E for unchanged presentation, marker gating, initial typing, address isolation and switch behavior. No new live/hidden-window E2E of injected transient refusal was run; recovery is covered through helper and actual React component focused tests. No live changes or commits.

Final source SHA256: hostedStreamViewer.ts5c1c09fff1b36068f0d1f374b3725cde3c8ae06aec2964dd6cde1154c3e50059; HostedBrowserPage.tsx64dcad66d5a22c4a50a5b9ae6196322db5e69dc6defa8d196056f6b86e15e4e7.
