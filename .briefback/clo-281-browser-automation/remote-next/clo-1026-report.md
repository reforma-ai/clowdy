# CLO-1026 hosted pointer delivery

Implemented uncommitted on hosted-click base09b1ba49d plus coordinator integration. No agent action/approval broadening, file transfer, synthetic touch, dependencies, native panel edits, live resources, commits/PR/push. CLO-1025 fixtures/snapshot stayed untouched.

## Exact scope

- Protocol: packages/protocol/src/hostedBrowserStream.ts +test; hostedBrowser.ts +test
- Runtime: apps/daemon/src/browser/hosted.ts; new hosted-pointer.ts +test
- Worker: apps/daemon/src/backend/worker/hostedBrowserStream.ts +test
- Advertisement: apps/daemon/src/http/routes.ts; test/hosted-browser.test.ts
- Viewer: packages/app/src/features/browser/HostedBrowserPage.tsx +test; hostedStreamViewer.ts +test
- Disposable evidence: [archived pointer relay evidence](https://github.com/reforma-ai/clowdy/tree/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/pointer-relay); new selection compatibility probe under research/hosted-pointer-fixture

Fresh pointer:true on successful streaming open gates rich input. Stream-only finite mouse move/down/up/cancel plus bounded wheelXY reuse session/control ID/revision. Old clients/workers retain click and vertical scroll; no speculative probe. Viewer captures image pointer events, preserves press/release/keyboard ordering and coalesces adjacent moves/wheels only. Native HTML drop uses ordinary mouse events and final target-over progression; no experimental interception. Secondary/double click and hover supported without duplicate legacy activation. No new controls/panels.

Device state records original document, gesture epoch and last confirmed CSS point. Bounded cleanup bypasses frameACK, regular input queue and client-cancel dependency. It attempts native cancellation and same-live-document release, retaining usable tab/form state; incidental click/drop is accepted per settled decision. Replacement document gets no stale release. Worker and tab admission barriers reject commands queued before cancellation; late completion cannot release or cancel a fresh gesture. Ten-second held-input lease also cancels. Truly failed connection keeps existing recovery behavior.

## Verification

Protocol36 focused tests pass. Runtime/worker20 tests58assertions pass, including cancellation admission and new gesture safety. Viewer42 tests pass, app/protocol typechecks0, scoped15fileBiome0. Final daemon/app typecheck status recorded on task. Earlier agent regression checks passed and agent actions were not edited.

One independent integrated reviewer found three lifecycle defects: queueddown aftercancel, releaseSent leaking between gestures, and blur forgetting localpointer. All fixed with regressions; same reviewer final re-review found no remaining confirmed findings. Root also requested old-up/new-gesture epoch regression, implemented and passing.

Actual HostedBrowserPage+HttpTransport+enrolled relay+sandboxedChromium156 proof: nativeHTMLdrop,JSslider,textselection,hover,secondary/doubleclick,wheelXY,keyboardinterop; delayed bridge75ms perTCPchunk/direction; hide/projectswitch sameUUID oneopen retainedform; navigation no staleup inreplacement; resize cleanup/newgesture; absentmarkerlegacyclick; normal/narrow screenshots inspected. All final fixture modes exit0. Commands/logs/limitations: [archived README.md](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/pointer-relay/README.md). Scoped source fingerprints: [archived source.sha256](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/pointer-relay/source.sha256).

Selection initially failed because fixture endpoint was beyond intrinsic16pxtext in absolute zeroheight layout; rawCDP800/noAuto/noStream reproduced it. Corrected fixture endpoint, not product code. See research/hosted-pointer-fixture/selection-compatibility.md.

Resources stopped, generated credential deleted. Limits: local disposable relay, synthetic renderer DOM events yield trusted deviceCDPevents; no OS capture outside hiddenwindow, historicalworker executable matrix, deployedCloud or arbitrary latency guarantee. Modest delayedlink verified. No full repo suite run.

## Coordinator guard corrections

The follow-up production delta is limited to `apps/daemon/src/browser/hosted.ts`; targeted regressions and fixture support are in `apps/daemon/src/browser/hosted-agent.test.ts`. Passive rich pointer moves are suppressed while the existing agent attachment callback is present, preserving the grant and avoiding hover effects on its target. Ordinary manual hover remains enabled. Deliberate down, wheel and keyboard retain takeover; release and cancellation do not independently revoke authority. No new authority state or API was introduced.

Agent click now completes held-pointer cleanup before hover and final geometry/origin checks. The pre-cleanup geometry baseline remains, so a scroll during cleanup rejects the click before mouse dispatch. Authorization is rechecked after cleanup. Related keyboard input now cleans up before reading its context and checks authorization after that wait.

Checks (all exit 0):

- From `apps/daemon`: `bun test src/browser/hosted-agent.test.ts src/browser/hosted-pointer.test.ts src/backend/worker/hostedBrowserStream.test.ts --timeout 20000`: 60 tests, 216 assertions
- From `apps/daemon`: `bun run typecheck`
- From repository root: `bunx biome check apps/daemon/src/browser/hosted.ts apps/daemon/src/browser/hosted-agent.test.ts`: two files clean
- Independent read-only scoped re-review by `pointer_guard_review`: no blocking findings

New regressions prove passive hover does not dispatch or take over, deliberate down takes over and subsequent manual hover works, and changed scroll during held-pointer cleanup prevents agent mouse dispatch. The hover test uses the existing attachment callback directly; it does not construct a new broker grant. The cleanup regression exercises viewport change, not a new held-cleanup authorization revocation scenario. Existing grant revocation tests also pass.

Revised fingerprints for the eight original production paths and the added regression file are in [archived review-fixes-source.sha256](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/pointer-relay/review-fixes-source.sha256). Original `source.sha256` is retained as the exact earlier real-relay evidence boundary. No new real Chromium/relay or screenshot run was performed for these guard corrections. Earlier disposable relay and inspected screenshots are reused only for unchanged viewer and gesture cases; these two corrections are verified by focused runtime regressions and independent source review. No live environment or other work was changed, and no commits/PRs were created.

## Final integrated check

The coordinator matched all nine revised hashes in an isolated `6963291fa` candidate. The focused macOS run returned 63 daemon passes with 38 Linux cases skipped, 42 viewer passes and 36 protocol passes. All three typechecks and scoped Biome passed. A fresh disposable enrolled relay run with the 75 ms link bridge passed `basic`, `navigation` and `absent`. The current basic screenshot was inspected. The absent case suppresses the capability marker and uses the current worker binary.

Sandboxed Linux returned 40 passes on the hosted suites and one failure in the existing Chromium root-refusal diagnostic. A focused comparison reproduced the same failure on the pointer candidate and the unchanged parent `hosted.ts` in all 12 repeats each. The startup diagnostic issue is handled independently of the pointer changes.
