# Compact panel swipe performance

Feature `CLO-1213`.

On an Android release build the sidebar's bottom controls and chat header can disappear while the track is between views. Chrome on the same device appears smoother. The shared shell reads panel widths after changing styles in the touch handler, scales the entire chat through the gesture, and mounts the tools while dragging toward either side. A physical Android device is unavailable for this change.

## Gesture rendering (`CLO-1215`)

- [x] Measure the panel offsets once per gesture and write the newest translation and scrim opacity once per frame.
- [x] Keep the chat at a stable scale and mount the tools only when moving toward or displaying them.
- [x] Cancel pending frame writes on release, cancellation and unmount. Keep the committed view and the end of the drag synchronized.

## Verification (`CLO-1214`)

- [x] Check touch gestures in the MobileShell, horizontal swipe, and swipe tracker suites. All 44 tests passed, along with app type checking, scoped lint, and the production mobile bundle.
- [x] Observe the real compact shell with Chromium touch input. At 420px the same drag kept its 203px position while panel width reads dropped from 60 to 3 and style recalculations from 91 to 39. The left drag did not mount the tools after the change.
- [x] Inspect the header and bottom controls during the gesture at 390px in dark mode and 420px in light mode, including a populated conversation. Verify navigation to tools, return to chat, and cancellation. Physical WebView flicker, sustained device performance, and temperature still need a device check.
