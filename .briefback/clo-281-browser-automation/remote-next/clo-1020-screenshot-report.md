# CLO-1020 default hosted viewport screenshot

Tested checkout HEAD 9c308400432f6259d4688275364b3f3d4fc27682 plus uncommitted files identified in clo-1020-screenshot-evidence.sha256. No commits, PRs, live services or production device access.

## Ownership and supported action

Changed only apps/daemon/src/browser/hosted.ts agent screenshot/admission paths, adjacent hosted-agent.test.ts and test/hosted-agent-real.ts, plus this report/evidence. No viewer, HTTP capability marker, renderer stream, protocol, relay, favicon, Auto or native screenshot source edits.

The existing granted browser tool now supports `{type:'screenshot'}` for the default visible viewport. fullPage:true, any clip and unknown options refuse before capture; fullPage:false is the equivalent default viewport form. There is no silent fallback from a requested unsupported option.

The same run, active lease, previously approved origin/document probe and verified top-only HTTP(S) scope are required. Every asynchronous boundary checks the existing grant and navigation generation. The capture is followed by a fresh document-scope read before constructing BrowserResult; the broker still stages output until the REPL's existing approval/publication path completes. Takeover, navigation, revocation and changed/opaque/framed scope withhold the image.

## Capture/result reuse and limits

Native browserScreenshot.ts was inspected and is unchanged. Its result contract allows JPEG or PNG, and its compositor viewport path uses Page.captureScreenshot with captureBeyondViewport:false. Hosted capture reuses the existing JPEG_QUALITY (65), host encoded-length budget and daemon safeImageDimensions validation. It adds the existing screenshot action to hosted admission and returns the ordinary BrowserResult image plus current tab identity/generation.

HostedTab.frame is deliberately not called: it downscales to the viewer's Auto budget, applies a crop, changes viewer geometry state and triggers recapture. Those side effects are inappropriate for an unscaled agent viewport capture. The new same-file agent path captures JPEG from the current viewport surface, without clip/Auto downscaling, using captureBeyondViewport:false and fromSurface:true. It does not change stream capture or emulation.

Physical viewport preflight and returned image validation both cap each side at 4000 pixels, therefore at most 16 million pixels. Encoded output is capped at the stricter existing host limit of 1 MiB of base64 characters (also below the browser result's 4 MiB limit). Empty/noncanonical base64, invalid JPEG markers/dimensions and oversized data refuse; no automatic resize or format fallback is added. The canonical JPEG/dimension checks bound data but do not introduce a new image decoder.

## Verification

- Worker-owned focused hosted tests: `bun test src/browser/hosted-agent.test.ts --timeout 20000` from apps/daemon, 21 pass/97 assertions, exit0
- Broker/REPL regression: `bun test src/browser/broker.test.ts test/browser-repl.test.ts --timeout 20000`, 144 pass/438 assertions, exit0
- Daemon `bun run typecheck`: exit0
- Scoped Biome and diff whitespace checks pass
- Independent review found a real output-cap mismatch (preflight16M versus image-helper40M). Fixed with 4000-side limits at both boundaries, plus a 5000×5000 encoded-JPEG regression test. Re-review passed with no remaining blocking findings

Focused screenshot tests cover approved capture metadata, unsupported clip/full-page/unknown fields without capture, denied/stale grant or scope, malformed/oversized payloads, oversized reported viewport and actual encoded dimensions, changed context during/following capture and a held response after revocation. Existing input tests remain in the same file.

Actual sandboxed Chromium fixture command (exit0):

```sh
docker run --rm --init --name clo1020-screenshot-real --network none \
  --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges \
  --security-opt seccomp=/tmp/clo1013-scratch/seccomp/playwright-seccomp.json --shm-size 256m \
  --mount type=bind,src=/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy,dst=/repo,readonly \
  --workdir /repo/apps/daemon --env CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell \
  --entrypoint /usr/local/bin/bun clo1015-chromium-bun:latest test/hosted-agent-real.ts
```

Observed PASS for actual HostedBrowser→explicit grant→BrowserRepl screenshot following origin approval; a held real screenshot result is discarded after manual takeover; a new run whose origin approval refuses reaches zero agent capture calls. Viewer detachment, keyboard/Unicode and manual stream tests also remain in the fixture. Fixture uses a real sandboxed Chromium launch, disposable profiles/container, isolated network and read-only checkout, never Docker1/2 or live devices.

A second successful run enabled optional CLOWDY_SCREENSHOT_EVIDENCE=/evidence/viewport.jpg with a scratch /tmp/clo1020-screenshot-evidence mount. The returned JPEG was visually inspected: an 800×600 complete viewport showing Granted page, its button and edited input, with no viewer Auto crop. The disposable image is not repository content; its CJK text renders with missing fixture fonts, while DOM input assertions still verify Unicode. This optional output only writes the already-approved result.

Native behavior remains covered by the broker/REPL regressions and unchanged Desktop source; no new Electron capture changes or live UI checks were needed. Renderer streaming, Auto and favicon code paths were source-reviewed unchanged; the prior keyboard slice's 29 Linux legacy stream tests cover those unchanged paths, and were not rerun solely for this additive agent branch. No full suite was run.

## Remaining scope

Default viewport screenshots only. Clip/full-page capture, verified framed-page scopes and remaining agent navigation/click implementation are later slices. No new target-selection UX, remote Desktop access or production admission surface. Overall CLO-1020 stays In progress; this bounded screenshot slice is verified and ready for coordinator integration.
