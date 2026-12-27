# Mouse input in the hosted Browser

The streamed panel at `7b2073702` treats each mouse action as a single command. This is enough to activate a button and scroll vertically. The viewer has no remote pointer lifetime, so holding and moving the mouse cannot select text, move a slider or drag a card.

- `packages/app/src/features/browser/HostedBrowserPage.tsx` maps an image click to normalized coordinates. It prevents the browser from dragging the JPEG itself.
- `packages/protocol/src/hostedBrowserStream.ts` reuses the HTTP click and vertical wheel commands and adds stream-only typing and editing keys. There is no move, down, up or cancel command.
- `apps/daemon/src/browser/hosted.ts` checks the displayed revision for input, translates the point into CSS pixels and emits an immediate single left press and release. It emits a wheel event with zero horizontal delta for scroll.
- `packages/app/src/features/browser/hostedStreamViewer.ts` already scopes the control queue to the current session. A held pointer also needs cleanup on the device if the client can no longer send an up event.

These are source findings. Use the disposable enrolled relay fixture for a before-and-after check. Include both a pointer-handler widget and an actual HTML draggable and drop target. Chromium may handle native HTML dragging differently from a pointer-handler widget, so verify the two with the installed headless builds before settling the mouse dispatch adapter. The current scope is page mouse input. A file dragged out of the local filesystem into the remote tab would require a separate upload path.
