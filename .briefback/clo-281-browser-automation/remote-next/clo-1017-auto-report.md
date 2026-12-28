# CLO-1017 Auto fit delivery

Uncommitted Auto slice following capture68cf42872. Owned schema/capture: packages/protocol/src/hostedBrowser.ts, hostedBrowser.test.ts, apps/daemon/src/browser/hosted.ts, test/hosted-browser-stream.test.ts. Owned app: HostedBrowserPage.tsx, hostedStreamViewer.ts and helper tests. No keyboard/favicon/native/general bridge/relay registration changes. Coordinator owns stream=1 HTTP marker independently.

Optional autoSize {width,height} is accepted only with viewport:null; integer sides200..3840. Omission retains800×600 legacy behavior. Effective Auto dimensions are stored in the same tab independently of explicit emulation. Capture acceptance follows those CSS dimensions; encoding remains bounded800×600. Resize uses existing revision invalidation so old pointer geometry is rejected.

Stream app observes available page content size with ResizeObserver, coalesces changes80ms, sends only streaming viewport:null actions, and prioritizes latest resize over stale pointer input. Clicks remain blocked until matching crop renders. Mobile emulation stays fixed until Auto is chosen. Image contain/upscale preserves aspect ratio and pointer coordinates exclude letterboxing. Legacy polling does not send autoSize or change its presentation.

Checks: schema11 tests pass; disposable sandboxed Chromium matrix6 cases/90 assertions pass (Auto320×602 and1400×900, trusted coordinates/stale revision, mobile/legacy snapshots/reset); app viewer27 tests pass; app/daemon/protocol typechecks exit0; seven scoped files Biome exit0. No full suite run.

Real enrolled relay UI proof: wide650×601→narrow320×601→wide650×601 used same session and one HTTP open. JPEG649×600/319×600 remained under encoding cap. Requested normalized(.25,.75) clicks arrived as CSS(162,450) and(79,450), within1px rounding. Actual toolbar iPhone18Pro402×874@3/mobile→Auto650×601 passed. Detailed final screenshots, legacy verification and cleanup in real-ui-clo1017/auto evidence report.

Limits: uses disposable local relay/sandbox Chromium156 and hidden Electron, not deployed Cloud or live devices. No typing/favicon slice or performance claim. No commits/PR/push/deployment.
