# Pointer input for the streamed Browser

**Feature:** CLO-1014. **Stage:** CLO-1026. **Working chat:** `cht_01MAW1TGKWC9CHD3EHWPY0C0BR`. **Research:** [Current mouse input](../research/hosted-pointer.md) and [Chromium pointer probe](../research/hosted-pointer-fixture/README.md).

The Web and Desktop Browser viewers should let the user drag items, select text, move sliders, hover, double-click, use a secondary button and scroll in both directions on the device. Use the existing authorized stream and its displayed-frame geometry. Preserve basic click and vertical scrolling on older workers and HTTP polling. Local file transfers, touch synthesis and agent commands are outside this stage.

Use a fresh per-session capability for richer pointer input. Keep page input bounded under latency. Preserve the order of press and release, coalesce stale moves, and cancel the active gesture on viewer loss, navigation, geometry change or takeover. The worker must release or abandon any pressed state on the original page even if the viewer disappears. Reuse applicable input and acknowledgement code and avoid sending a second synthetic click after a gesture.

**Interrupted gestures.** Preserve the open tab and its form state. Try to cancel the old gesture, then finish releasing the button at its last device-confirmed position if necessary and the original document still qualifies. Use bounded cleanup that does not wait behind the stream queue. An ordinary page-side click or drop caused by releasing in the original document is acceptable. After navigation or tab replacement, discard old pointer work and send no release to the replacement. An unresponsive browser follows the existing recovery behavior.

- [x] Verify the CDP input sequence for real HTML drag and drop, pointer-handler widgets and text selection in disposable Chromium. Headless Chromium 156 passed without drag interception. Target movement before release is needed to deliver drag-over.
- [x] Connect the mouse gesture to the existing viewer, stream protocol and hosted browser. `HostedBrowserPage.tsx` and `hostedStreamViewer.ts` own viewer events and ordering. The hosted stream protocol and daemon own validation, revision checks and device-side cancellation.
- [x] Exercise the production Browser panel with a disposable enrolled worker and relay. Cover an actual HTML drop, pointer-based dragging, text selection, hovered controls, wheel and mouse buttons, and a gesture interrupted on navigation, resize, device switch or disconnect. Check a delayed link and absent capability. Inspect screenshots, run focused checks and obtain independent review.

The production pointer stage can use the hosted-click base `09b1ba49d`. CLO-1020 has released `hosted.ts` and is researching production admission without edits to shipped files. The CLO-1025 performance run keeps its existing checkout snapshot and fixture unchanged.

Implementation and focused/relay/review evidence: [CLO-1026 report](clo-1026-report.md)
