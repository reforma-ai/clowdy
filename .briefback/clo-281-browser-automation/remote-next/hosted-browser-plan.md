# Device-hosted browser preview

Feature: CLO-544. The device-hosted browser runs on the selected Linux worktree device and uses the existing Browser panel in Desktop and Web. [The native plan](native-desktop-plan.md) covers the preferred Desktop mode wherever the selected device supports it. CLO-1014 replaces snapshot polling in the hosted mode.

The [agent control plan](agent-browser-plan.md) tracks CLO-1020. The hosted viewer remains independent of browser agent action execution and reuses the same authorized tab.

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

[CLO-1013 results](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/hosted-stream-fixture/README.md) from a local 800×600 Chromium fixture: median click to received frame fell from 59 to 32 ms on the static page, and input p90 under a slow viewer fell from 44 to 4.8 ms. Motion at nearly 60 fps used about 5.5 MB/s. A delivery-only cap reduced bytes without reducing capture CPU proportionally. Use these figures for comparison with the daemon implementation. Relay, browser decode and visible latency remain to be measured.

## CLO-1015 — Push frames from the browser

- [x] Expose an internal subscription for the existing sandboxed Chromium tab. Start compositor-driven capture when a viewer attaches and stop capture when no viewer needs it. Deliver compressed frame bytes with the page and viewport information required for presenting the image and mapping controls. Release stale work at renderer changes. The existing hosted HTTP contract remains usable until the stream is wired up.
- [x] Keep input separate from waiting for the next frame and its delivery. Preserve ordering for input and navigation and deliver at most one newest pending frame behind an in-flight frame. Close subscriptions with their session, and verify a slow viewer cannot hold the browser open or stall input. Check navigation, emulation and pointer coordinates on disposable Linux Chromium.

The implementation under review passed 29 hosted-browser tests on sandboxed Chromium 156 arm64. It pauses capture when a viewer falls behind and restarts capture on the next read. In a moving-page probe, capture at one frame in four cut good-link capture CPU from 38% to 19% of one core, but the probe missed 19 of 25 isolated page changes. Leave `everyNthFrame` at 1 by default while measuring transport and video options.

After a page change, the viewer needs a frame with a usable capture time and a displayable address before input can resume. Capture retries are bounded to about five seconds, after which it can detach and reattach to the same tab. The existing HTTP snapshot operation remains available. Chromium's screencast event does not identify the document in its pixels. The 50 ms settling interval filtered delayed frames in the tested builds and remains a timing assumption.

Completed in `68cf42872` after independent re-review. The coordinator matched the capture files to the verified hashes and ran 46 tests through sandboxed Chromium 156, including the Cloud relay. The implementation thread also checked capture and navigation against Chrome 159.

## CLO-1016 — Wire the frame stream and input through the relay

Depends on CLO-1013 and CLO-1015. Admit an explicit versioned, owner-scoped stream through the existing relay. Bind it to the selected device, project and hosted session. Carry binary frames with flow control. Carry ordered control independently of frame acknowledgements. Keep one hosted session, navigation model and permission policy for both delivery paths. Negotiate streaming only when the client, relay and worker support it. Keep the old polling path available to compatible older components. Coordinate any shared relay changes with the Cloud-native browser stages in [the Cloud plan](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/cloud-browser-plan.md).

The worker joins the already-open session for the same actor and project using `HostedBrowser.subscribe`. Give each client at most one unacknowledged frame. Use the frame's sequence for delivery acknowledgement and its revision and crop for input mapping. Version the messages so the viewer knows how to decode the frame. The worker must terminate the subscription on disconnect or revocation even while the page is static. Preserve independent control processing and reattach the same hosted tab within its session lifetime.

The sandboxed Chromium 156 relay test passes through an enrolled daemon, with the browser subprotocol and the web client's same-origin bearer. It checks a rendered JPEG packet, click navigation, reattach to the navigated page, rejection of an invalid message, recovery, and revocation. The Desktop workspace proxy directs the tab's HTTP commands to the same worker scope when the stream capability is advertised. The real panel and mixed component versions still need an integrated check.

## CLO-1017 — Use the stream in Browser

Depends on CLO-1016. Reuse the tab and toolbar. Match the viewport to the available panel area in Auto, retain emulation settings, and display the page's icon via the authorized device. Hiding Browser or switching worktrees should detach the viewer and suspend frames while the page remains available within the bounded device session. An explicit tab close should release it. Ignore old frames and input after resize, worktree switching or session replacement.

Verify scroll and typing, moving content, real panel sizes, detaching and reattaching, a slow connection and the healthy-link baseline through a real disposable Cloud relay. Report actual click-to-display latency, visible frame rate and bandwidth before and after. Inspect the live panel at normal and narrow widths.

The [real Browser panel proof](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/real-ui-clo1017/README.md) confirmed clicks, narrow and normal layouts, live tab retention across project switching and recovery using the existing Reload button. Single click samples were 86–148 ms with push and 444 ms with polling on that fixture. These are observations of click to address/frame, not a latency distribution. Auto still renders at 800×600 and letterboxes. Typing and a device-rendered favicon still need implementation.

Extend the unpublished v1 contract in this branch for Auto first, using an optional bounded content size in the existing viewport action. Keep the legacy HTTP request and polling path for clients, workers and relays without the stream capability. Server-side typing should share the same tab input primitive as [CLO-1020](agent-browser-plan.md). Device favicon delivery stays a separate slice in this stage so it can verify icon retrieval and safe rendering independently.

[Auto verification](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/clo-1017-auto-report.md) used one enrolled Chromium session at 650×601, 320×601 and back at 650×601. Clicks matched within one CSS pixel. Device emulation could return to Auto, legacy HTTP retained its old size, and the encoded JPEG remained within 800×600. The Auto slice passed independent review and is committed in `f53a87b3a`. The wire codec and its tests landed separately in `23ce178d9`; the relay registration awaits the reviewed Cloud transport changes in the same shared files.

The [favicon probe](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/favicon-proof/README.md) loaded a device-only icon in sandboxed Chromium and rendered a bounded 32×32 PNG. The first production slice uses the existing Browser tab icon with an optional PNG data URL capped at 8 KiB in frame metadata. Retrieve same-origin icons asynchronously in the device browser, omit credentials as the native icon loader does, and refuse redirects. Use the normal placeholder while the icon is unavailable. Tab/navigation generation and the viewer's session scope must reject late icons. Start with the tested PNG path and verify any additional input format before accepting it. The production helper and viewer are independent of the daemon tab attachment being changed in CLO-1020.


The [integrated favicon check](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/clo-1017-favicon-integration.md) passed with Chromium and the existing Browser panel through an enrolled relay. The device retrieves public same-origin PNGs and sends a bounded 32×32 icon with the stream. Missing, unsupported or slow icons use the standard placeholder. Navigation, stream detachment and viewer replacement discard stale icon results. This optional metadata ships with the first coupled stream client and worker. The earlier HTTP polling preview does not depend on it. Keyboard input is tracked separately in this stage.

[Keyboard verification](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/clo-1017-keyboard-report.md) covers typing, editing keys, composition and paste events with a disposable enrolled relay and sandboxed Chromium. Only a successful streaming open from a capable runtime enables the focused input. Stale actions and actions queued before a refusal are discarded. A fresh click returns focus for new input.

## CLO-1018 — Compare capture rate and video encoding

Depends on CLO-1013 and can run alongside stream integration. Compare Chromium-side capture limiting with a send-side cap at the same visible update rate. Use a native browser decoder to verify what the viewer sees. Compare a practical low-latency inter-frame codec if the fixture can capture and encode through a representative Linux path. Keep the page, viewport and visual quality checks matched. Record the extra encoding and deployment costs, measured bandwidth and tail latency before selecting any production encoder.

The [measurement pass](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/hosted-stream-fixture/README.md) put median click-to-visible at about 316 ms for polling and 61 ms for binary push in the same-host browser fixture. Offline H.264 encoding compressed the scroll sample to about 735 kbit/s, versus 13.5 Mbit/s for the ffmpeg JPEG reference. Keep adaptive, one-frame delivery with compositor JPEG for this slice. Leave capture thinning off by default because it can miss isolated page updates. Encoder selection needs a comparable online decode/paint and deployment check.

## CLO-1025 — Verify performance through the enrolled relay

Use the existing panel, enrolled worker and disposable relay from the integrated checks. Record input-to-visible latency, presented updates and transferred bytes under baseline and delayed delivery. Verify that the newest frame catches up and that input and frame acknowledgments make progress during the delay. Use the earlier polling figures as a separate baseline unless they can be reproduced with the same page and measurement method. Record the exact delay and test environment alongside the results.

The [pinned relay run](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/performance-relay/README.md) at `7b2073702` measured median click-to-visible latency of 34 ms for streaming and 69 ms for HTTP polling with no added delay. A 150 ms one-way link changed those to 332 ms and 504 ms. These are click-only results with different stream and polling frame dimensions.

The initial burst test counted renderer sends only until the paint probe returned, then fetched device events later. With a common completion window and unique click targets, the [accounting follow-up](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/performance-relay/README.md#accounting-follow-up-2026-12-27-same-pinned-revision-7b2073702) found 15 of 15 clicks acknowledged and delivered on the keyboard-capable stream. The last of five rapid clicks took 1.34 seconds to appear because the viewer waited one round trip before sending each next action. The pinned HTTP fallback delivered 11 of 15 clicks. It kept the first waiting click and discarded the later four. The rich pointer path and stream with absent input capability are separate follow-up cases.

## CLO-1029 — Retain clicks in fallback mode

Depends on CLO-1026 for ownership of the viewer code. Preserve click order in the existing stream and HTTP fallback paths under a bounded queue. Coalesce scrolling without replacing clicks, preserve input failure and stale page/device handling, and avoid replay. Verify with the corrected CLO-1025 burst proof against the current streamed-pointer and fallback paths.

The [fallback delivery check](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/clo-1029-report.md) verified all 15 trusted clicks on both fallback paths at 150 ms added delay per direction, from a pinned baseline of 11 clicks with HTTP polling.

## CLO-1030 — Reduce input latency on delayed links

Uses the corrected pointer baseline from CLO-1025 and depends on the completed fallback viewer work in CLO-1029. At `1a40baf3e`, 15 trusted clicks used 30 acknowledged commands and sequential click-to-visible latency was 685.5 ms at 150 ms one-way delay. The worker already serializes controls in order and separately reads frame acknowledgements. The viewer currently waits for a control result before dispatching the next ordered gesture event. Use a bounded send window for eligible input while preserving navigation, revision, cancellation and failure fences. Repeat the same delayed enrolled relay workload and account for each click and drag phase before comparing visible latency.
