# History and device emulation in the Browser toolbar

CLO-997 extends the device-hosted viewer in the existing Desktop and Web Browser panel. The user selected both history controls and device emulation. Reuse the existing toolbar layout and device picker, with no additional panel. The browser and its network stay on the selected worktree device.

- [x] CLO-999 admits setup reads and installs on the Desktop socket. The regression reproduced `unsupported_route` and passed after the fix at `a69197f3b`. The same handlers remain on HTTP and Cloud.
- [x] CLO-1000 extends the owner-only preview with Back, Forward, Reload and Viewport at `f8e3e0022`. History includes links and in-page navigation. A standard blank page shows its own frame and keeps Back available. The viewport uses the shared native device presets and emulation commands at `77a4361f7`, with a bounded capture size.
- [x] CLO-998 adds Back, Forward and the existing device picker in the hosted toolbar. An older daemon or relay still permits opening addresses, basic reload and page input. Input waits until the new image source is displayed after a viewport change.

## Verification

The browser ran in sandboxed Chrome on a disposable Ubuntu 24.04 arm64 device. All ten real-browser tests passed, including navigation by link, same-document history, current-page reload, and mobile pages with and without a viewport tag. Emulated pages recorded trusted clicks and scroll input. The Cloud fixture passed twelve assertions, including an authenticated setup read on the interactive socket, history, and correct click targets at 402 × 874 and 874 × 402 with device pixel ratio 3. Auto restored the preview's 800 × 600 viewport.

In hidden Electron, inspected the 350 px empty toolbar in light mode, the existing picker at 440 px and the selected phone at 360 px in dark mode. App browser and device-branch (39), Desktop emulation (14), interactive socket (16), protocol policy (281) and localization (8) checks passed. App, Web, Desktop, Protocol and daemon typechecks passed. No live services were deployed.
