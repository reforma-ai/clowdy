# Production favicon relay/viewer proof (CLO-1017)

Actual HostedBrowserPage and HttpTransport connected through disposable backend/enrolled worker to sandboxed HeadlessChromium156, using production hosted.ts favicon integration. No product files changed by this proof. Fixtures here only.

Own container clo1017-favicon-relay-disposable used existing clo1015-chromium-bun, cap-drop ALL/cap-add SYS_CHROOT, no-new-privileges, existing Playwright seccomp profile,256m shm, read-only repository mount. Only backend bridge5391 and evidence5392 were published on host127.0.0.1. Actual page/icon server bound an unpredictable container127.0.0.1 port42387, never published. Own Vite5389 proxied authenticated /v1 requests to enrolled relay. Response HTML charset explicitly UTF-8. Private connection.json token generated and deleted on teardown; no tokens in logs.

Final commands from repository root (each hidden Electron exited0): `bun .../favicon-relay/shoot.mjs public 650`, `missing 320`, `slow 650`, `reattach 650`, `auth 650`. Logs and PNGs share those names. All five final screenshots opened with view_image and inspected.

Observed:

- Public PNG from device-only loopback appeared as terracotta tab icon through actual stream metadata, existing BrowserFavicon src; client receives data:image/png, never the origin URL
- Navigation to /missing removed old icon and displayed diamond placeholder at320px while the live page continued
- /slow icon handler waited2500ms; production helper timed out/fell back while page remained usable; trusted DOM click then navigated Chromium to /missing, delivered live frame and kept placeholder
- Hide during /slow then reattach used identical hosted session, no additional HTTP open/close; slow frames omitted icon and no late old result appeared; explicit address navigation back to public page restored PNG. Final reattach log has confirmed production frame7 with favicon:true after return
- /auth icon returned401; placeholder displayed, existing tab/page stayed usable
- Device evidence page-events.json shows all /icon, /icon-slow and /icon-auth fetches with Cookie:false and Authorization:false despite page setting HttpOnly cookie. Trusted click after timeout recorded trusted:true
- Existing Auto controls continued after attachment/reattachment; metadata crop650x601 or320x601, without page/runtime replacement

Setup correction: first reattach screenshot runner returned before confirming new-page frame, leaving screenshot in transient loading state despite earlier boolean. Fixed fixture runner to wait for matching latest frame URL and settle; reran reattach exit0, final screenshot confirms restored public icon. No product defect.

Stopped exact own container (auto-removed) and own Vite command session (exit130); fixture container test terminated on SIGTERM. Hidden screenshot children exited0. No live app/user devices, Docker1/2, commits/PR/push touched.

Limits: this is local disposable enrolled relay, not deployed Cloud. It verifies production icon retrieval→wire→actual UI, missing/auth/slow placeholders, navigation/reattach and trusted-click usability after fetch timeout. It does not inject a stalled CDP optional-command timeout (author focused tests own that case), rotate physical device credentials, benchmark bandwidth/CPU, support ICO/cross-origin icons, or exercise keyboard. Existing image lacks git and logs fixture personal-space warning; enrolled browser project still works. Concurrent other source HMR occurred between runs; final five screenshot runs completed0.
