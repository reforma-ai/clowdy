# The Mac app's tabs on the web, end to end

Runs the real parts together: a disposable backend and an enrolled daemon (`relay.test.ts`), the app's `BrowserViews`, `BrowserAgent` and `DesktopTabs` in an isolated Electron profile (`app.cjs`), and the web's `DeviceBrowserTabsPage` over the relay (`viewer.tsx`, `vite.mjs`). It uses no account and touches no running Clowdy.

```bash
bun .briefback/clo-281-browser-automation/research/native-stream-check/run.ts [folder for screenshots and logs]
```

It takes about 40 seconds, prints a line per step, and ends with `ALL CHECKS PASSED` or `CHECK FAILED` and the step.

## Result, 2026-12-28, macOS 27.3 arm64, Electron 45

All steps passed twice with the display off and the screen locked, and three times with the display on:

- The web says when the app is closed, and lists its tabs once it connects. A local file shows no address or title.
- A tab on show: a click changes the picture in 88 to 94 ms and typing arrives. The page keeps its 700×500 in the app.
- A still page has two image pixels for each CSS pixel on a Retina screen, also in a hidden tab. A moving one has 1.5, and is sharp again about 0.3 s after it stops.
- A hidden tab, or a tab whose window is hidden, takes the size of the web panel, and its own size again afterwards.
- An agent and a viewer in one tab. A click from the web takes over.
- An address opens a tab in the app without selecting it there.
- Closing a tab, also when the page refuses. Leaving and reloading a page that asks to stay opens no question in the app.
- A renewed sign-in token leaves the stream alone. A cut stream, or an app that was away for a moment, comes back without a press. Nothing stays attached at the end.

## What it found

- With the display off or locked, macOS counts every window as hidden, the invisible host too. A page then draws nothing: 0 frames and no change after a click. `setBackgroundThrottling(false)` brings 60 frames a second and 8 to 20 ms from click to frame. It has to be repeated after each navigation, as Chromium gives each page a new widget.
- `showMessageBoxSync` for a page that asks to stay stopped the app's main process.
- An address given before the first picture never left the web client.

## Limits

- The backend runs on the same Mac, so the times leave out a real network.
- The window of the check is off screen. When macOS reports no `hide` or `show` for it, the check sends the event itself and counts it in `eventsSentByTheCheck`. A window on screen reports `hide` after about 265 ms.
- Windows was not tried.
- A click in the first moments, while the page takes the size of the panel, is ignored, as in the hosted browser on Linux.
