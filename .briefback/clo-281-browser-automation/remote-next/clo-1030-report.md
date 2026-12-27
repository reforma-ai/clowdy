# CLO-1030 bounded hosted input window

Fresh successful stream open advertises inputWindow:4. Only that marker enables up to four in-flight ordered input controls. Existing control IDs, bounded socket/worker limits and viewer FIFO are reused. Frame ACK remains independent. Missing marker preserves serialized stream behavior and CLO-1029 HTTP/fallback behavior.

Optional inputEpoch fences the worker queue: a matched-epoch refusal advances the fence; stale pipelined controls return conflict without dispatch or repeated epoch increments. Cancellation advances the fence immediately, bypassing the ordered queue. Stale cancellation cannot interrupt a new gesture. Legacy absent-epoch controls/results retain their wire format. Viewer retires queued input, drains old results before fresh input and takes the maximum returned epoch despite out-of-order cancellation results. Navigation/resize use the cancellation barrier, and scope or route replacement closes the attachment. No hosted.ts or agent-registration changes.

Independent review found old window/barrier counters retained on explicit reopen. Fixed and regressed. Adjacent pending Auto resize state also resets on reopen to avoid a pre-existing stuck retry.

## Checks

- Worker focused tests: 18 passed, 62 assertions
- Protocol focused tests: 38 passed
- Combined worker/HTTP test: 21 passed, 9 real-Chromium tests skipped without browser environment
- Daemon and app `bun run typecheck`: exit 0
- App `bun run test src/features/browser/hostedStreamViewer.test.ts src/daemon/hostedBrowserStream.test.ts src/features/browser/HostedBrowserPage.test.tsx`: 61 passed before two added viewer regressions; subsequent viewer-only test: 27 passed (including both regressions)
- Root `bunx biome check` on all 11 changed production/test files: exit 0
- Independent scoped read-only review: no remaining blocking findings after recovery fix

Real proof uses the corrected single accounting harness in an isolated snapshot with own ports 5689/5691/5791/5792. Baseline c-pointer-stream-d150-r1 at 1a40baf3e is reused, not rerun. Full measured evidence and exact differences are in clo-1030-proof.md. No live app/device, existing Docker 1/2, commit or PR was touched. Full repository suite was not run.

## Final production SHA256

- `9d7edf9c53f862b467226409bf39b3b4773b0752d50627a5944419095f061b3e` `packages/protocol/src/hostedBrowser.ts`
- `ed49707d1ff59170c5e39d659854eb046105e39d40b882bfeffa4d3546c03d71` `packages/protocol/src/hostedBrowserStream.ts`
- `ae546aa00ac159a4db05b540bc230ce9180d5018714e5b009974e1b1a340835e` `apps/daemon/src/http/routes.ts`
- `7a1fd44b0a0fbd49f6734ac7a8ba03bef4779b1f55ebdd46e8cf9127dacff628` `apps/daemon/src/backend/worker/hostedBrowserStream.ts`
- `cfee06401cd7419bd73ff4866e53ea291c628e06d4ddc3be9b68fe113da86069` `packages/app/src/daemon/hostedBrowserStream.ts`
- `c2d3b8591ce155bd475855b42d687fee4a4e8677d2c4d00cdfd9a502a5793da8` `packages/app/src/features/browser/hostedStreamViewer.ts`

## Observed delayed-link result

Final corrected accounting run: 15 trusted ordered clicks and all 30 phases acknowledged. Sequential click-to-visible p50 391.4 ms versus accepted 685.5 ms baseline; last burst down send wait 377.8 ms versus 2289 ms. Native HTML drag presented drop in 931.2 ms versus 1342.5 ms with marker masked on the same server/link. Both preserved trusted drag-over/drop progression. All three measured commands and hidden clients exited 0; screenshots inspected; own resources stopped and credential removed. One run per case, not a matrix or general performance guarantee. Snapshot overlays only six pipeline production paths onto pinned baseline. The later error-retry Auto resizing reset is outside measured happy-flow scope and recorded in final versus measured hashes. Real Chromium refusal-race coverage is not claimed; focused tests and source review cover the epoch fence.

## Final integrated check

All six production hashes matched in a clean `9bd9a1e0d` candidate. Daemon tests passed 21 cases with 9 Linux-only cases skipped, app tests passed 63 cases, and protocol tests passed 38 cases. App and daemon typechecks and scoped Biome passed. The coordinator inspected the captured native drop image.

The corrected harness on that candidate repeated the 150 ms one-way click scenario under tag `coord1030-`. It delivered 15 unique trusted clicks in order and acknowledged all 30 control phases. Click-to-visible p50 was 378.9 ms and p90 was 383.1 ms in this run. The last burst press was sent 371.5 ms after dispatch. This is a second scoped happy-flow proof with the final retry-state correction, not an aggregate latency distribution.
