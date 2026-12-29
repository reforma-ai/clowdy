# Device-profile favicon proof (CLO-1017)

Research fixture only, 2026-12-27. No capture/protocol/registry/app/Auto production files changed. `proof.mjs` uses a private debugging pipe to the existing sandboxed HeadlessChrome156.0.8078.159 image. It creates a named isolated world for the main frame with universal access false, discovers the DOM link rel=icon, and runs a fixed same-origin PNG retrieval program. The client provides neither code nor icon URL.

## Command and observations

From repository root:

```sh
docker run --name clo1017-favicon-proof --pull never --rm --init --network none --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges --security-opt seccomp=/tmp/clo1013-scratch/seccomp/playwright-seccomp.json --shm-size 256m --mount type=bind,src="$PWD/.briefback/clo-281-browser-automation/remote-next/favicon-proof",dst=/evidence clo1015-chromium-bun node /evidence/proof.mjs
```

Final command exit0. Container's network is none; its HTTP server binds its own127.0.0.1. There is no host-published port and no client network request to the origin. Chromium receives the profile's HttpOnly cookie from page response; icon endpoint rejects callers without it. The isolated world obtained the icon with that cookie (same-origin credentials) and produced a32×32 normalized PNG,134 input/output bytes. `icon.png` was inspected with view_image, a terracotta square.

Adversarial outcomes (asserted by the fixture):

- SVG MIME rejected before decode
- SVG falsely labeled PNG rejected by signature
- Declared1MB response rejected; chunked80KB response rejected and reader canceled past64KiB
- PNG header claiming100000px width rejected before decode
- Slow response aborted in402ms under400ms timer plus scheduling
- Cross-origin candidate skipped before fetch
- Navigation while a delayed request was pending destroyed the execution context; no result published
- Synthetic device-generation change while delayed good PNG retrieval completed discarded the result

All image output is re-encoded PNG through a32×32 canvas. Input limits64KiB, dimension limits256×256 before decode, decoded dimensions must match declaration, output data URL≤8192 characters. Redirects use error semantics, not arbitrary follow. All rejected cases keep the existing placeholder. Abort finally runs even after header/type rejection. These are fixture policy choices, not production APIs.

Own named container auto-removed after final command; initial anonymous failed/cleanup attempts also no longer running. Browser and private profile cleaned up. No Docker1/2/live resources touched. First seed PNG was invalid and failed bitmap decode; fixture now creates its valid seed with Chromium canvas before navigation. An initial successful assertion run was interrupted during cleanup; final pipe cleanup was fixed and final run exited0.

## Smallest recommended integration

A conservative first implementation can use the existing tab's fixed isolated-world program without universal access, same-origin PNG only, bounded reader, validated header dimensions, browser decode and normalized PNG. Authorize via existing actor/session path and capture/tab identity; never expose generic evaluation or fetch to the client. Reuse BrowserFavicon src with bounded PNG data URL/Blob, not a URL to the icon origin.

Before and after await, daemon must compare session/tab/navigation epoch and selected-device/auth generation; clear icon on navigation/device replacement and discard late results. Actual navigation context loss is demonstrated; device epoch is simulated in fixture and production integration is not implemented. Internal source error should become no icon, not a tab failure or raw log.

## Limits

This is intentionally not generic favicon parity: only same-origin PNG candidates, first DOM icon link or /favicon.ico fallback, no ICO/JPEG/WebP/SVG, CDN/cross-origin/no-CORS, data/blob icons, dynamic link mutation observer, redirects, HTTP authentication or service-worker-specific behavior tested. PNG-only recommendation trades coverage for a small bounded decoder surface. Native Browser currently omits credentials; including profile cookies for same-origin hosted icons is an explicit behavior difference requiring coordinator decision. This fixture demonstrates it, not an automatic recommendation to expand all fetch credentials.

Bytes consumed by our reader and normalized output are bounded. This is not a proof that Chromium's network stack allocates no extra buffers or that malicious image decoding has a hard CPU deadline; predecode limits reduce the surface, daemon-level operation deadline should fence publication. No worker relay or actual existing BrowserFavicon component render was needed: inspected raster is suitable src input, parent checked component source separately. No claims about older browser versions; feature-detect supported commands and safely keep placeholder on failure.

## Documentation consulted before new API use

- [CDP Page.createIsolatedWorld](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-createIsolatedWorld)
- [CDP Runtime.evaluate](https://chromedevtools.github.io/devtools-protocol/tot/Runtime/#method-evaluate)
- Context7 `/chromedevtools/devtools-protocol` query: isolated world/evaluation parameters, checked2026-12-27 (current tip-of-tree docs, not a pinned156 guarantee)
- [MDN Fetch](https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch) for credentials, abort and streaming response consumption
- [MDN createImageBitmap](https://developer.mozilla.org/en-US/docs/Web/API/Window/createImageBitmap) for browser image decoding

Network.loadNetworkResource was considered with parent but not used: stream reads bound consumption rather than necessarily the completed resource download/backing storage. A future broader browser-context network path requires separate version/limit proof.

Suggested wire shape (coordinator review only): optional frame favicon state of a normalized `data:image/png;base64,...` string bounded to8KiB, or null to clear; carry the full current small icon state on every frame so latest-only dropping cannot lose an icon update. BrowserFavicon receives that src directly and makes no origin request. Icon retrieval runs asynchronously outside next/control; completion checks daemon session/page/device generations, updates cached icon state and requests recapture so even a healthy static page publishes the update. Measure repeated icon byte cost before designing revision-only metadata plus a separate icon channel. No such production wire change is applied by this proof.
