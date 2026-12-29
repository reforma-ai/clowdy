# CLO-1028 actual approval and equivalent target presentation

Actual UI proof, not completed production selector integration. All edits are new fixture files here; shipped source and benchmark assets untouched. CLO-1031 authority and normal target endpoint integration remain outstanding.

## Observed

`bun .../clo-1028-fixture/shoot.mjs approval` exited0. Inspected approval.png: actual open site approval for a non-loopback fixture origin with Deny/Allow for this chat/Allow once. The card came from real HttpTransport run items following a normal ScriptEngine computer_js call. No approval spy, seeded decision or fabricated stream item was used. The normal Allow once button sends run.decide through the enrolled worker HttpTransport. The later actual card displays Allowed once.

Final `bun .../clo-1028-fixture/shoot.mjs panel` exited0. Inspected panel.png: actual HostedBrowserPage renders the Chromium heading/input/button and run-created URL. Target tab ID `AC4F3A24A55A824A2BACD43DD958CC00` remained the same through bootstrap and hide/show; JPEG frames3–8 retained the same URL. HTTP action records contained no open or close during target bootstrap or hide/show. The target came from actual createAgent metadata in a trusted fixture wrapper, not the production selector API. Only the fixture transport explicitly enables target presentation.

The ordinary run stays active during this equivalent target proof. An earlier immediate-finish attempt correctly retired the unscoped session because the scaffold had no CLO-1031 presentation lifetime. This is not a UI defect or evidence of run-finish retention. Real retention must be rerun with the new authority source. Full place switching, hostile scope cases, selected-tab adoption, close/disconnect/takeover and actual selector endpoints are not proved here.

## Isolation and cleanup

Own container `clo1028-panel-visual`, own Docker network `clo1028-fixture-net`, loopback relay5891 and Vite5889. Reused git-enabled `clo1027-runtime:latest`, non-root image user, cap-dropALL/cap-addSYS_CHROOT, no-new-privileges, existing namespace seccomp profile, shm256m, read-only repository mount. Container-only alias `approval.clo1028.test:127.0.0.1` points to its own HTML server. No external page/live service, Docker1/2, live app or user window was used.

The initial internal network could not expose its published port in this environment; the final dedicated bridge published only127.0.0.1:5891. Backend/worker/profile were disposable. Vite proxies actual HTTP/WebSocket to that backend. Generated credentials lived only in temporary `/tmp/clo1028-visual-evidence/connection.json`, served through middleware, never printed/checked in, and deleted on teardown.

Container ran `CLO1028_CONNECTION=/evidence/connection.json CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell bun test /repo/.briefback/clo-281-browser-automation/remote-next/clo-1028-fixture/relay.test.ts --timeout 600000`. Final setup exited0 on SIGTERM after51.43s, one fixture/two inherited enrollment assertions: setup completion, not an automated UI test count. Hidden Electron screenshot commands exited0 and images were inspected. Exact Vite process exited130; own container/network removed and credentials deleted.

Final candidate hashes:

```text
ffbe08d065cda954024a480f237f037e7ece68d256e9b123a2e4c8ecd12fc034 packages/app/src/features/browser/HostedBrowserPage.tsx
940e688c425046f549d360115ae3ab660cd261de2dcdfe008ef64a0bc14bad70 packages/app/src/features/browser/hostedStreamViewer.ts
a3e929943877a6d619c4b2096fdd9d3495c89a4aba700daa2661dddf4593109c apps/daemon/src/browser/hosted.ts
a5ba5a3d7e528010f3a60c96455157e41c8a0e1add7251b2d45859458fae7ebf fixture.tsx
9f609b5ee8adce6eadc99a7255abb993f096c9c86366f97de768e60f77588aa1 relay.test.ts
afcdcc8a0e78478ebbe3f1918db6d5318dd4f87d3f06a496761cc50c4d3a1e7d shoot.mjs
f183e924641222bd8b10bf99e47eda2d007a4d458caae71f43e92706564b3576 vite.mjs
```

Fixture corrections: read the actual folder through getProject (Harness.openRepo returns a legacy shape); omit direct-panel Place prop because the surrounding static RootStore lacks the actual daemon project filesystem. Full SidePanel/place integration is separate. No shipped source was changed to compensate for fixture limitations.
