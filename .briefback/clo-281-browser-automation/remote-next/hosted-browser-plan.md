# Device-hosted browser preview

Feature: CLO-544. The first usable remote browser should run on the selected Linux worktree device, following the proof in CLO-980. Use the existing Browser panel in Desktop and Web. Native Desktop rendering remains in [the native plan](native-desktop-plan.md).

## CLO-992: Host one browser tab on the device

The Linux daemon can opt into an installed Chromium executable using `CLOWDY_HOSTED_BROWSER`. Launch Chromium without a display, with its sandbox enabled, a disposable profile, and a private debugging pipe. Require machine owner access. The API serves only the preview's navigation, frame, and input actions. Scope each session to a project and an unpredictable viewer ID. Bound the number and lifetime of running browsers and retire them on daemon shutdown.

The contract is `POST /v1/projects/:projectId/browser-preview`. Requests accept `open` (navigate or launch), `frame`, `click`, `scroll`, and `close`. The reply can contain one JPEG frame with the URL. Coordinates are normalized within the frame. Access through a workspace runs this same operation on the selected device.

Verify with a disposable Linux daemon and a real sandboxed Chromium: remote loopback, a changed frame after input, owner-only access, a distinct network endpoint seeing the Linux host address, and close or expiry. Check that Chromium does not listen for debugging connections.

## CLO-993: Reuse the Browser panel

Use the selected worktree's authenticated transport for the preview. Preserve the existing panel and its address control style. Request the next frame only after the previous request settles. Cancel outstanding reads and release the preview when the device changes or the viewer closes. A failed remote page reports its error in the Browser panel.

Verify navigation and input through the panel, including a change of device and the unavailable state. Start with the app's disposable test environment. Keep native local browsing on its existing path. Expand the preview after verifying this slice, including keyboard input, lower latency updates, and retained browser data.
