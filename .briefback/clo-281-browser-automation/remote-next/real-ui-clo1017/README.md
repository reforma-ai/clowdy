# CLO-1017 actual UI through enrolled Chromium relay

Disposable proof on 2026-12-27. Actual `HostedBrowserPage` and `HttpTransport`, existing toolbar and hidden Electron screenshot runner, actual backend + enrolled worker + sandboxed Chromium Headless Shell 156.0.8078.159. No live app, user device, Docker 1/2, shared protocol/capture or product files changed by this proof.

## Setup

`relay.test.ts` reuses `apps/daemon/test/backend-workspace-fixture.ts`: temporary backend database, disposable daemon data, controller-approved client and enrolled machine, project fixture and loopback HTML page. The repository is mounted read-only into own container `clo1017-real-ui-disposable` from existing `clo1015-chromium-bun` image. Container flags: `--cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges --security-opt seccomp=/tmp/clo1013-scratch/seccomp/playwright-seccomp.json --shm-size 256m -p 127.0.0.1:5391:5391`, env `CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell`. No Chromium sandbox disabling switches.

Container TCP bridge exposes its backend loopback listener to host port 5391; own Vite process port 5389 proxies HTTP/WebSocket /v1 to that listener and rewrites origin to the backend origin. This is test infrastructure, not a replacement authorization/runtime. HttpTransport still performs owner-only HTTP open and the actual authenticated enrolled relay WebSocket. Fixture tokens were kept only in generated connection.json (not logged) and deleted on teardown.

Start Vite: `CLOWDY_VITE_CACHE_DIR=/tmp/clo1017-real-cache node .briefback/clo-281-browser-automation/remote-next/real-ui-clo1017/vite.mjs`. Run screenshots from repository root: `bun .briefback/clo-281-browser-automation/remote-next/real-ui-clo1017/shoot.mjs 320` or `650 legacy`, and `650 stream recover`. Scripts render into the existing static RootStoreProvider but the hosted component uses real HttpTransport, not FixtureTransport. Shell screenshot invocations all exited 0.

## Observed

- Actual DOM pointer click generated a Chromium page navigation to /next, updated address and green JPEG containing Changed page after trusted click
- Stream single-sample click-to-address/frame observation was 106.7 ms at 650px, 147.5 ms at 320px; another normal run observed 85.6 ms
- Old 350ms polling path single sample was 444.3 ms with expected HTTP frame requests; stream path sent no HTTP frame requests
- These are timer-sampled click-to-frame/address observations, not distributions or exact compositor-visible latency. Final screenshots prove the changed frame became visible; bandwidth and CPU not measured
- Stream hide/unmount then remount reattached identical session with no additional HTTP open or close. New frame URL remained /next. Legacy hide still closes its session and returns to New tab, matching its previous behavior
- Narrow 320px and normal 650px screenshots inspected with view_image; toolbar fits, image aspect ratio preserved. Independent Auto resize is not implemented: actual source remains 800x600 and letterboxes in the available panel
- Forced actual session close through HTTP detached the stream and removed old frame while preserving /next in address. Reload remained enabled. Explicit Reload issued HTTP open for /next, attached and rendered a new frame; no automatic reopen. See expiry.log and recovery.log
- Renderer status in own container: UID1000, CapEff zero, NoNewPrivs1, Seccomp2, two seccomp filters. A sandbox helper retained SYS_CHROOT; no claim all Chromium-related helpers had zero caps

Evidence files: stream-320.log, legacy-650.log, expiry.log, recovery.log; viewed stream-320.png, stream-650.png (final explicit recovery), expired-650.png (expired UI), legacy-650.png. The initial normal stream screenshot was overwritten by later normal recovery capture; its earlier observation remains in the tool execution record.

## Limits and cleanup

Typing cannot be exercised end-to-end because wire has no keyboard/text action; HTML fixture exposes an input documenting that limit. Switching to an unrelated device/project and stale generation rejection are covered by focused app tests, not this real UI run. Hide/return and actual disconnect/recovery were exercised. Slow-viewer window bound is covered by focused worker tests, not a throttled real UI benchmark. No deployed cloud or outside egress was used.

The existing image has no git, so daemon personal-space initialization logged a git-unavailable warning; browser project/relay still initialized and worked. No production defect found in this proof. Own container stopped and removed; exact own Vite process stopped via its command session (exit130). Hidden Electron exits0; temporary connection token file removed. No commit/push/PR.

## Real project switching and generation cleanup follow-up

Recreated only own disposable container/Vite resources, same sandbox image/flags. Added `otherProjectId` (the disposable daemon's existing personal project) to fixture setup and actual component controls to render that distinct project without navigating it. `switch.mjs` ran via hidden Electron three times, all exit0. `switch.log` holds the full switch/return/generation case; `switch-other.log` and `switch-return.log` hold intermediate screenshot captures.

Observed original live page opening once, project switch detaching the real WebSocket, no image/address in the new project (New tab), and stale original-image click/load events sending no controls or HTTP open/close. Returning original project attached the exact same session and rendered a new actual Chromium frame: one HTTP open total, no close. Then actual HttpTransport.close() changed generation, detached the connection, removed image, retained address/error, and stale old-image click/load sent no controls/open/close. This checks transport invalidation rather than rotating a real account credential or changing to another physical enrollment.

Inspected `switch-other-650.png` (empty unrelated project), `switch-return-650.png` (original page returned) and `switch-generation-650.png` (closed generation with preserved address/error). No production edits. Own replacement container stopped/removed and exact Vite command session stopped (exit130); generated connection token file deleted again.

This supersedes the earlier limit saying all project switching/stale generation evidence came only from focused tests. Real different-project selection, return and transport-close invalidation now have UI/relay proof. Different physical device enrollment and delayed network packet injection remain untested here; stale DOM events were deliberately dispatched on the removed genuine image as the hostile late-input/load case.

## Auto sizing slice real relay proof

Own replacement container `clo1017-auto-ui-disposable`, same Chromium156 image/sandbox flags and read-only repository mount; extra loopback port5392 served bounded synthetic page event evidence. Own Vite5389 and hidden Electron actual HostedBrowserPage/HttpTransport. No production edits by this proof. Scripts now include auto.mjs and close-sessions.mjs. Ran `bun .../auto.mjs`, `auto.mjs narrow`, `auto.mjs mobile`, and `auto.mjs legacy`; final runs each exited0. Output saved as auto-wide.log, auto-narrow.log, auto-mobile.log, auto-legacy.log; page events in auto-page-events.json. Opened/inspected auto-650.png, auto-320.png, auto-legacy.png with view_image.

Observed actual Chromium CSS/crop size650×601 ->320×601 ->650×601 as the same mounted panel element was resized, with one HTTP open and one stream attachment total. Image fills available page content after toolbar/tabs, not a scaled800×600 letterboxed page. Encoded JPEG natural size649×600 or319×600 remains within800×600 independently of CSS geometry. Source report from real page confirmed innerWidth/innerHeight. Normalized quarter-width/three-quarter-height clicks became trusted browser events162,450 at650×601 and79,450 at320×601, within1 CSS pixel rounding. Resize controls advanced displayed revision4->5->6; no stale coordinate effect observed.

Actual existing Device size toolbar option iPhone18Pro produced crop402×874, ratio3/mobile metadata, then selecting Auto restored650×601/null viewport without reopen. Final normal screenshot is after this return to Auto. Legacy mode omitted stream advertisement, sent only original HTTP actions, produced800×600 JPEG and displayed it at650×487.5; no autoSize or stream calls. This verifies missing-capability interoperability, not an actual old binary deployment.

Setup attempts discarded: initial app source/Vite reload destroyed screenshot frame; rerun after sources stabilized passed. Concurrent screenshot sessions briefly hit existing maximum browser-session count; closed only own logged fixture sessions and reran narrow successfully. Initial fixture text omitted charset, so screenshots show a mojibake multiplication sign; fixture now specifies UTF-8, which does not affect measured geometry. No production defect found here. Browser resize events include transient800×600 while desktop metrics reset; accepted frames only show requested dimensions in final logs.

Stopped/removed exact own container; exact own Vite command session exited130; temporary connection.json token deleted. Existing Docker1/2 and live app/devices untouched. Keyboard/favicon out of slice; no slow-network or real old-worker binary probe. Capture/protocol/app authors own tests/typechecks; this evidence covers actual Auto UI/relay/capture behavior.
