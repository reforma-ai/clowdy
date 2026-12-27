# Device-hosted browser preview

Feature: CLO-544. The first usable remote browser should run on the selected Linux worktree device, following the proof in CLO-980. Use the existing Browser panel in Desktop and Web. Native Desktop rendering remains in [the native plan](native-desktop-plan.md).

## CLO-992: Host one browser tab on the device

The Linux daemon can opt into an installed Chromium executable using `CLOWDY_HOSTED_BROWSER`. Launch Chromium without a display, with its sandbox enabled, a disposable profile, and a private debugging pipe. Require machine owner access. The API serves only the preview's navigation, frame, and input actions. Scope each session to a project and an unpredictable viewer ID. Bound the number and lifetime of running browsers and retire them on daemon shutdown.

The contract is `POST /v1/projects/:projectId/browser-preview`. Requests accept `open` (navigate or launch), `frame`, `click`, `scroll`, and `close`. The reply can contain one JPEG frame with the URL. Coordinates are normalized within the frame. Access through a workspace runs this same operation on the selected device.

Verified at `8421ac2d9` on arm64 Linux with Chromium Headless Shell 156. The five daemon checks passed, including owner-only access, loopback JPEG frames and a trusted click, close interrupting a pending navigation, a bounded request body, and cleanup after the Chromium leader exits. A separate endpoint on the Docker bridge reported the browser device's IP. The relay test passed for an owner request and denied another member. The browser used a private debugging pipe. Public egress through a deployed server was outside the fixture.

## CLO-993: Reuse the Browser panel

Use the selected worktree's authenticated transport for the preview. Preserve the existing panel and its address control style. Request the next frame only after the previous request settles. Cancel outstanding reads and release the preview when the device changes or the viewer closes. A failed remote page reports its error in the Browser panel.

Use the same new-tab strip and server and link card in the hosted viewer. Open entries in that viewer through the selected device, including its loopback addresses. Keep the selected device when the card opens server output or a launch file. Closing the hosted tab releases its session and returns to the new-tab page. The preview holds one tab.

Verify navigation and input through the panel, including a change of device and the unavailable state. Start with the app's disposable test environment. Keep native local browsing on its existing path. Expand the preview after verifying this slice, including keyboard input, lower latency updates, and retained browser data.

The hidden Electron visual check used the actual hosted viewer and HTTP transport connected to the disposable Linux daemon through a loopback relay. Entering the fixture URL displayed Linux loopback and clicking on the image generated one trusted click on the device and updated the image. This check does not use the deployed cloud or the user's live workspace.

A clean snapshot at `1fc5357cc` with the Browser panel changes passed 161 focused app tests and the production web build. The tests cover a missing device binding, links to the selected device, serial input while frames are in flight, and clearing old frames when the selected transport changes. Full package typechecks remain red on existing Source Control and task-preview test types and on the relay's invalid-body result types. The focused browser changes did not report type errors.
