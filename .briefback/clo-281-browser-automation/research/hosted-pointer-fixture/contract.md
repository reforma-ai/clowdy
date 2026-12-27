# CLO-1026 implementation contract proposal

Research only; production edits are not authorized by this probe. Final feasibility observations live in README.md/probe evidence beside this file.

## Smallest wire surface

Fresh positive per-session pointer support on the existing successful streaming open, validated in hostedBrowserReplySchema like keyboard:true. Stream version alone is insufficient. Missing support preserves old click/vertical scroll; old HTTP body/schema stay unchanged. No speculative pointer probe.

Add stream-only mouse action with finite phase move/down/up/cancel. Move/down/up carry normalized displayed-image coordinates; finite left/right/middle button, buttons bitmask limited to supported buttons, modifiers0..15, clickCount1or2 for down/up. Cancel needs no client coordinates: device tracks original active gesture. Hover is move with no button. Add stream-only wheel with bounded deltaX/deltaY in CSS pixels and current displayed point/modifiers. Never accept arbitrary CDP dictionaries, client dragData, files, touch or pen.

Reuse existing session ID, control ID and displayed revision. Worker tracks at most one active mouse gesture with original tab/root CDP session/document identity/revision. Validate combinations/order and outstanding buttons. Preserve down/up boundaries and keyboard/focus ordering in bounded queue; coalesce only consecutive moves within same held state/gesture, sum/clamp adjacent wheel events. Frame acknowledgements stay independent. Never emit legacy click after rich up; explicit clickCount2 generates real double-click semantics without duplicate activation.

Renderer pointer capture keeps receiving moves/up beyond image bounds; blur/lostcapture/visibility/unmount/nav/resize/scope failure clears local queue and requests cancel. Device cleanup is mandatory even if client cannot send cancel: viewer close/replacement/revocation, document or geometry invalidation, takeover and bounded idle gesture lease cancel held state on original session. Stale up/down must not act on replacement document. Cleanup may bypass current admission only to release/cancel original state; no clicks/newgesture on changed page. If original target is gone, abandon state; ambiguous failure must not transfer held state to another runtime or session. Determine cancel-vs-release sequence from real probe. Escape is a page action, not a generic cleanup substitute.

If native drag works with mouse events, do not enable interception. If interception becomes necessary on a supported build, keep captured dragData device-side, bound it and reject files. Do not create a second viewer channel or expose raw drag payload to client.

## Exact proposed ownership for implementation

- Protocol owner: packages/protocol/src/hostedBrowserStream.ts and tests (stream-only action validation/bounds), hostedBrowser.ts/test (fresh optional pointer marker). Keep old HTTP actions.
- Viewer owner: packages/app/src/features/browser/HostedBrowserPage.tsx (pointercapture/button/doubleclick/wheel/nativeJPEGdrag suppression), hostedStreamViewer.ts and tests (ordered boundaries/coalesced moves, fencing/cancel). Reuse existing image mapping, keyboard FIFO and session marker.
- Device input owner: new apps/daemon/src/browser/hosted-pointer.ts/test for gesture state and root-session cleanup; minimal hosted.ts lifecycle integration after CLO-1020 releases it. Preserve common agent click primitive and grant/takeover rules; do not duplicate its authority tracking. hosted-stream.ts types only as needed.
- Worker owner: backend/worker/hostedBrowserStream.ts and tests for revision/ownership/control bounds and detach cleanup; minimal http/routes.ts/test positive pointer marker after runtime implementation. Relay registration/transport requires no new operation.
- Integration verification owner: dedicated new fixture under this directory or later sibling, never mutate CLO-1025 performance snapshot. Final proof actual enrolled relay UI under delayed link and absent marker plus independent review.

## Documentation checked before new input calls

Context7 /chromedevtools/devtools-protocol queried for dispatchMouseEvent/cancelDragging/drag interception. Official definition: https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Input.pdl (accessed2026-12-27). Coordinates and wheel deltas are CSS pixels; buttons/mousebutton/modifiers/clickCount are distinct. cancelDragging has no parameters. setInterceptDrags/dispatchDragEvent are experimental; docs presence is not installed-version evidence. Actual156 support and behavior must be proven, not inferred.

## Feasibility findings affecting cleanup

Chromium156 supports native HTML drag with ordinary mouse events if target receives dragOver before release; interception is not required for baseline. Do not wait for compositor/frame ACK between gesture boundaries.

Cleanup cannot sit behind the normal input queue. During native HTML drag, awaiting cancelDragging acknowledgement before dispatching release stalled in two2500ms attempts. Issuing cancellation and original-document release without awaiting cancel first succeeded without drop. During a JS pointer slider, cancelDragging alone did not clear app-held state; a mouse release was needed. However release with clickCount0 still emitted click. Therefore cancellation is not proven side-effect-free merely by setting clickCount0.

After committed navigation, release on the same target/session delivered pointerup into the replacement DOM. Original CDP session is necessary but not sufficient: document identity must also match. After replacement, cancelDragging only, abandon original gesture locally, then allow only a new explicit revision-fenced gesture; no stale mouseup. The probe verified no pointerup on replacement and a fresh gesture worked. If original target is gone, abandon without redirecting cleanup to another target. Any ambiguous cleanup must fail closed rather than promise safe replay. See final probe notes for outside-viewport release followup and residual click risks.

Final cancellation caveat supersedes the earlier single successful native-cancel observation: repeated native drag cleanup acknowledgements were inconsistent, including when release was issued before awaiting cancel. Offscreen(-1,-1) release also emitted click to a pointer-captured slider. No generic click-free cancellation is proven. Initial implementation must either accept/document an unchanged-document release side effect or retire the original hosted tab when cancellation must guarantee no further page activation; never silently replay cleanup on a replacement document/runtime. Cancellation acknowledgement deadlines must be independent of the blocked gesture queue. If retirement is required, preserve address and require explicit reopen using existing recovery UI.
