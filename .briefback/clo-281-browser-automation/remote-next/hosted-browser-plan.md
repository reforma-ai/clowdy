# Device-hosted browser preview

Feature: CLO-544. The device-hosted browser runs on the selected Linux worktree device and uses the existing Browser panel in Desktop and Web. [The native plan](native-desktop-plan.md) covers the preferred Desktop mode wherever the selected device supports it. CLO-1014 replaces snapshot polling in the hosted mode.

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

## CLO-1013 — Measure the cost of the frame stream

The current viewer waits 350 ms after each request settles. The worker asks Chromium for a full JPEG per update and sends base64 in the JSON reply. Input waits behind an in-flight screenshot. Compare that baseline with compositor-generated frames pushed as binary, using acknowledgements and retaining at most the newest pending frame for a slow viewer. Route input independently of frame acknowledgements.

Use the same viewport and page for both paths. Measure click to updated frame, transferred bytes, capture and decoding cost, and behavior while idle, scrolling, and showing motion. Check that slow links do not accumulate stale updates. If bandwidth remains the dominant cost, compare a video codec with inter-frame compression, including text quality and device CPU cost before adding an encoder dependency.

[CLO-1013 results](../research/hosted-stream-fixture/README.md) from a local 800×600 Chromium fixture: median click to received frame fell from 59 to 32 ms on the static page, and input p90 under a slow viewer fell from 44 to 4.8 ms. Motion at nearly 60 fps used about 5.5 MB/s. A delivery-only cap reduced bytes without reducing capture CPU proportionally. Use these figures for comparison with the daemon implementation. Relay, browser decode and visible latency remain to be measured.

## CLO-1015 — Push frames from the browser

- [ ] Expose an internal subscription for the existing sandboxed Chromium tab. Start compositor-driven capture when a viewer attaches and stop capture when no viewer needs it. Deliver compressed frame bytes with the page and viewport information required for presenting the image and mapping controls. Release stale work at renderer changes. The existing hosted HTTP contract remains usable until the stream is wired up.
- [ ] Keep input separate from waiting for the next frame and its delivery. Preserve ordering for input and navigation and deliver at most one newest pending frame behind an in-flight frame. Close subscriptions with their session, and verify a slow viewer cannot hold the browser open or stall input. Check navigation, emulation and pointer coordinates on disposable Linux Chromium.

## CLO-1016 — Wire the frame stream and input through the relay

Depends on CLO-1013 and CLO-1015. Admit an explicit versioned, owner-scoped stream through the existing relay. Bind it to the selected device, project and hosted session. Carry binary frames with flow control. Carry ordered control independently of frame acknowledgements. Keep one hosted session, navigation model and permission policy for both delivery paths. Negotiate streaming only when the client, relay and worker support it. Keep the old polling path available to compatible older components. Coordinate any shared relay changes with the Cloud-native browser stages in [the Cloud plan](cloud-browser-plan.md).

## CLO-1017 — Use the stream in Browser

Depends on CLO-1016. Reuse the tab and toolbar. Match the viewport to the available panel area in Auto, retain emulation settings, and display the page's icon via the authorized device. Hiding Browser or switching worktrees should detach the viewer and suspend frames while the page remains available within the bounded device session. An explicit tab close should release it. Ignore old frames and input after resize, worktree switching or session replacement.

Verify scroll and typing, moving content, real panel sizes, detaching and reattaching, a slow connection and the healthy-link baseline through a real disposable Cloud relay. Report actual click-to-display latency, visible frame rate and bandwidth before and after. Inspect the live panel at normal and narrow widths.


The [integrated favicon check](clo-1017-favicon-integration.md) passed with Chromium and the existing Browser panel through an enrolled relay. The device retrieves public same-origin PNGs and sends a bounded 32×32 icon with the stream. Missing, unsupported or slow icons use the standard placeholder. Navigation, stream detachment and viewer replacement discard stale icon results. This optional metadata ships with the first coupled stream client and worker. The earlier HTTP polling preview does not depend on it. Keyboard input is tracked separately in this stage.

[Keyboard verification](clo-1017-keyboard-report.md) covers typing, editing keys, composition and paste events with a disposable enrolled relay and sandboxed Chromium. Only a successful streaming open from a capable runtime enables the focused input. Stale actions and actions queued before a refusal are discarded. A fresh click returns focus for new input.

## CLO-1018 — Compare capture rate and video encoding

Depends on CLO-1013 and can run alongside stream integration. Compare Chromium-side capture limiting with a send-side cap at the same visible update rate. Use a native browser decoder to verify what the viewer sees. Compare a practical low-latency inter-frame codec if the fixture can capture and encode through a representative Linux path. Keep the page, viewport and visual quality checks matched. Record the extra encoding and deployment costs, measured bandwidth and tail latency before selecting any production encoder.
