# CLO-1026 production panel relay evidence

This disposable fixture uses the actual `HostedBrowserPage`, `HttpTransport`, backend workspace relay, enrolled worker and sandboxed Chromium 156. The page origin binds to the container's loopback and is unreachable from the renderer. The renderer uses the established bearer subprotocol transport. No live app, user device, desktop focus, Docker 1/2, prior fixture or performance snapshot was used or changed.

## Reproduce

From the checkout root, start `CLO_POINTER_DELAY=75 sh .briefback/clo-281-browser-automation/remote-next/pointer-relay/run.sh` and `bun .briefback/clo-281-browser-automation/remote-next/pointer-relay/vite.mjs`. The relay adds 75 ms per TCP chunk in each direction; this is a delayed link, not a precise fixed RTT model. Run `bun .briefback/clo-281-browser-automation/remote-next/pointer-relay/shoot.mjs basic` and replace `basic` with `delayed`, `hide`, `switch`, `navigation`, `resize`, `absent`, `keyboard` or `narrow 320`. The hidden Electron screenshot runner never activates the user's app.

The own ports are 5439 (renderer), 5440 (container backend), 5441 (relay bridge) and 5442 (device event evidence). `connection.json` is a temporary credential file generated at startup and deleted at teardown; never commit or publish it. The named container is `clo1026-pointer-relay-disposable` and no other container may be stopped by this fixture.

## Observations

- `basic.log`: exit 0. Trusted Chromium events performed native HTML drop, JavaScript pointer capture slider drag, text selection (`Select this text with `), hover, secondary click, a double click from two complete pairs and horizontal/vertical wheel. Native drop succeeded without drag interception. Screenshot `basic-650.png` was inspected; toolbar, dropped state, slider, hover, scrollbars and form are visible.
- `delayed.log`: exit 0 with the 75 ms bridge. Reliable down/up pairs reached Chromium while movement was coalesced. Native drop, slider, secondary/double click and both wheel axes succeeded. Frames continued independently. This mode omits selection; final `basic` validates it on the same delayed bridge.
- `hide.log`: exit 0. Detach during a held slider produced a trusted release on the original document. Show reattached the same HTTP-opened session and a new gesture worked. The form remained present.
- `switch.log`: exit 0 on a final sequential run. Switching to another project removed the old image and released the original document. Returning reused the same single-open session and accepted a new gesture.
- `navigation.log`: exit 0. Replacing the document during a held gesture produced no stale `pointerup`/slider release in the replacement before its first fresh gesture. The fresh gesture succeeded.
- `resize.log`: exit 0. Resizing the actual fixture panel from 650 to 500 CSS pixels changed the Auto crop, cleaned up the held gesture on the same document and accepted a new gesture without reopening the tab. `resize-650.png` was inspected; the static fixture shell visible to its right is expected when the overlay width shrinks.
- `absent.log`: exit 0. Masking only the successful-open pointer marker kept the real runtime and transport, emitted no rich pointer/wheel controls and retained legacy click. This verifies absent advertisement, not an independently installed historical binary.
- `keyboard.log`: exit 0 on the delayed bridge. A real page click focused the hosted input surface, ordered End/type XYZ/Backspace produced `preservedXY` in the device form, then a slider gesture succeeded. `keyboard-650.png` was inspected. This checks pointer/keyboard interoperability without broadening keyboard behavior.
- `narrow.log`: exit 0 at 320 CSS pixels. Auto crop was 320 x 601. `narrow-320.png` was inspected: toolbar fits, the deliberately fixed-width test document scrolls horizontally and no extra product panel was introduced.

Each run records its own event offset. The final basic, switch, navigation and resize checks ran sequentially, avoiding unrelated tab evidence. Renderer events are synthetic events dispatched on the actual product image, then handled by production code; the resulting device events are trusted CDP mouse events. This is not proof of OS-level pointer capture outside the hidden window.

## Fixture corrections and limits

The first run exposed a React passive wheel warning; the viewer owner fixed production wheel prevention with a scoped nonpassive listener and the final basic/delayed runs passed without that error. The original selection endpoint was outside the intrinsic text width in a zero-height absolutely positioned test document. Raw CDP reproduced Chromium selecting the preceding `Drop here` text with that HTML. Ending inside the text at x160 fixes the fixture and selects the intended text; no production selection workaround was added.

This fixture verifies actual relay/document/scope behavior and visible panel states. It does not simulate a historical worker executable, Chromium process crash, worker stop, every packet rejection, or OS-level mouse capture; focused implementation tests cover those failure branches. The delay is bounded and modest; it does not claim arbitrary bandwidth/latency performance. Full test/typecheck/Biome and the independent integrated review belong to the coordinating agent.

## Cleanup

The owned disposable container and Vite process were stopped after verification. The generated connection credential file was deleted. No live resources were modified.
