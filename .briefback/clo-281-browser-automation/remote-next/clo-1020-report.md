# CLO-1020: first shared observation extraction

Date: 2026-12-27. First slice complete; CLO-1020 remains in progress. No commits, pushes or pull requests.

## Scope and ownership

Changed only:

- `apps/desktop/src/main/browser/browserAgent.ts`: the existing observe case awaits the shared operation with an Electron adapter
- `apps/desktop/src/main/browser/browserPageObservation.ts`: page-relative CDP command/metadata boundary and observation result construction
- `apps/desktop/src/main/browser/browserPageObservation.test.ts`: takeover, unavailable grant and completion-time user activity checks
- `remote-next/clo-1020-fixture/`: disposable real-host verification scripts and instructions
- This report and its adjacent `clo-1020-evidence.sha256`

The other dirty files in this shared worktree predate this slice. No edits to BrowserViews, BrowserSnapshot, BrowserBroker, hosted.ts, hostedBrowser.ts, hosted UI, main/index, protocol/build exports, manifests, backend/Cloud or profile persistence. No live app, development devices or production devices were used.

This is one compact extraction inside the existing task and plan, not a replacement delivery plan. Settled: extract observation first because it can run on both real hosts through the existing snapshot algorithm. Keep attachment, presentation and input unchanged until their respective seams are proven. Do not mark the overall task Done on this evidence.

## Source comparison and decision

`BrowserAgent.execute` remains the only action dispatcher. Its existing observe case calls `observeBrowserPage`; the awaited return retains the dispatcher's finally/cleanup lifetime. The adapter uses the existing lease and `#check`, rather than creating grants or accepting a second agent request format. User activity is read when observation finishes, preserving native behavior when a person interacts during a read.

`BrowserSnapshot` already has no Electron import. It issues Page.getLayoutMetrics, Runtime.evaluate, Accessibility.getFullAXTree, DOMSnapshot.captureSnapshot, DOM.describeNode and child-target discovery/attachment commands. The same reference numbering, password handling, diff baseline, modes and page-size calculations now run behind the shared observation boundary. Optional child sessions remain distinct from the page's root session. Snapshot navigation/detachment invalidation remains owned by the attachment lifecycle: Desktop already installs navigation/process-loss listeners when it first creates the tab's snapshot.

The new helper checks the existing lease callback before and after every CDP command and before returning. This fences subsequent reads and late output after takeover; it does not cancel a command already sent to Chromium. It adds no viewer visibility requirement.

The existing `DebugPipe.send` in daemon browser/hosted.ts has the same method/params/session shape, but its commands attach to a root target session. A hosted adapter must default an omitted session to that granted page's session and forward a supplied child session unchanged. The real Chromium fixture proves that mapping, including an explicitly asserted out-of-process frame ref. Electron's default page session is implicit in WebContents.debugger.

HostedTab currently assigns one pipe.onEvent callback for screencast delivery and page navigation/dialog handling. Agent observation must share that event delivery, not replace it. Electron-specific events and host assumptions remain in BrowserAgent/BrowserAgentEvents: visibility/background admission, debugger borrowing, selected file identity, input events, renderer loss, cursor/inventory cleanup and dialog quarantine. Hosted stream crop/revision admission is for manual viewer input, not agent page coordinates or run grants. HostedTab's automatic dialog dismissal also needs a deliberate agreement with agent dialog ownership before broader extraction.

## Verification

Tested checkout HEAD: `68cf428722392e5cd01caa1625c9c1093c485c3d`, with the uncommitted files listed above and existing unrelated shared worktree changes. Adjacent SHA-256 evidence identifies the tested owned production files, tests, snapshot and fixture scripts. Hashes identify those files only, not the complete environment.

- `bun run test src/main/browser/browserAgent.test.ts src/main/browser/browserSnapshot.test.ts src/main/browser/browserPageObservation.test.ts` from apps/desktop: exit 0, 3 files, 107 tests passed
- `bunx biome check apps/desktop/src/main/browser/browserAgent.ts apps/desktop/src/main/browser/browserPageObservation.ts apps/desktop/src/main/browser/browserPageObservation.test.ts`: exit 0, 3 files, no findings
- `bun .briefback/clo-281-browser-automation/remote-next/clo-1020-fixture/run.ts`: final exit 0 on macOS arm64, Electron 45.2.1 and network-isolated Linux arm64 HeadlessChrome 156.0.8078.159
- Chromium image: `clo1013-bench-chromium:latest`, ID `sha256:a8e450262836adcfd4c1f0a84dbf0534c0e1dd507b946e6385a44523e2c6554a`
- Chromium ran without --no-sandbox. The fixture asserted four renderer processes with Seccomp mode 2 and NoNewPrivs 1; Docker used the existing namespace seccomp profile, dropped capabilities except SYS_CHROOT, and enabled no-new-privileges
- Read-only independent review: one activity-metadata regression found and fixed with a completion-time getter and regression test; re-review found no remaining production findings

Electron evidence uses the normal BrowserAgent.execute entry and real BrowserViews tab in a hidden, nonfocusable window: open, observe including a child frame/password redaction, click, type, click Save, read back the changed page, screenshot, same WebContents, held CDP reply rejected after existing Desktop pause control, later input refused and field unchanged. No visible test window was opened.

Chromium evidence uses the same shared observation operation and BrowserSnapshot over a real debugging pipe: root/child session routing, password redaction, subsequent observation after CDP input primitives, screenshot primitive, observation before screencast attachment and after screencast stop, stable target identity, navigation invalidating old refs, and a held real reply rejected after the fixture's grant callback is revoked. This is a primitive/adapter proof; its click/type/screenshot sequence does not run BrowserAgent's dispatcher and is not described as hosted agent integration.

The closest existing tests are browserSnapshot.test.ts (recorded observation semantics) and browserAgent.test.ts (native dispatch/lease behavior). The new adjacent tests cover the new host boundary's authority fencing and completion-time metadata; the fixture covers real-host compatibility those recorded/unit tests cannot establish.

Earlier verification attempts failed before the final run: fixture import and ref-parser setup mistakes were corrected; Bun 1.4.4 in the Chromium 159 image aborted while opening child-process pipes (exit 134). The successful fixture uses the existing Node-based Chromium 156 image instead. An initial successful-action Chromium run hung during child cleanup and was stopped (exit 137); the fixture now kills the browser process group, destroys pipes and closes server connections. The final command exits cleanly and leaves no fixture container.

## Remaining wiring

1. Preserve BrowserBroker/repl admission, action IDs, run/chat/space/lease binding, terminal-run checks and result schema. Bind an admitted hosted run to its existing HostedTab target, not to a replacement target or viewer stream. No hosted agent API is added by this extraction.
2. Agree the shared source/build location with the coordinating chat before moving the CDP-only helper/snapshot into a daemon-consumable export. Importing BrowserAgent directly into daemon would still pull Electron; no package export or manifest was changed here.
3. Expose a page-relative hosted attachment adapter using the existing debugging pipe, root session and event multiplexing. Keep a snapshot per tab and call its navigation/detached hooks on the equivalent host lifecycle events. Supply cached title/address and current run-grant validity to the same observer. Keep the grant alive independently of viewer stream presence; revocation/tab close must invalidate the callback immediately.
4. Extract more of the existing dispatcher in subsequent small slices. Input must retain ref validation, user-serial fences, matched press/release acknowledgements and cleanup; Electron emulation/preview coordinates and native presentation remain host primitives. Screenshot must retain cursor hiding, generation fences, image limits and scale behavior. Unsupported host primitives should flow through the existing unsupported result/error contract rather than a second tool.
5. Wire the admitted hosted request into that same dispatcher and exercise the existing Browser panel on the same tab end to end. Verify real hosted viewer hide/disconnect and actual takeover through its normal control, including input and late results. This fixture's stopped screencast and boolean revocation are narrower evidence. Full shared hosted open/click/type/screenshot/takeover, real hosted grants, Chromium 159 compatibility, and unsupported host primitives are not yet verified. CLO-936 still owns connection loss and cross-device native grants.

No UI layout changed, so no app visual review was run. The generated screenshot payloads were checked as image output; no screenshot was saved or visually inspected. No package-wide typecheck or full suite was run.
