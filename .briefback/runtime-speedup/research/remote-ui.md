# Isolated full-renderer startup (CLO-959)

26 December 2026. This extends `remote-measurement.md` beyond store-only timing: a dedicated hidden Electron process loads the actual production `App`/`Shell` renderer and real chat list. Two private production bundles were built with the desktop Vite configuration, from `apps/desktop`, into `/tmp/clo959-ui-before` and `/tmp/clo959-ui-after`. Only four store sources differ: the baseline uses `c545b5c3fa44cf32839a261ddf715245b921a88a`; current includes the resume action-batching fix. Both bundles record their four source hashes; these are included in `remote-ui.json`.

No application preload, running Clowdy instance, real daemon, account, cloud, SSH connection or real data folder is used. The renderer receives separate local and enrolled FixtureTransports. The enrolled device resolves at RTT 0/80/250 ms, plus 800 ms when slow, 1200 ms when stalled, or returns offline after 1500 ms when dead. Remote reads and subscriptions also have the selected RTT added. These represent held responses, not actual TCP loss; the separate desktop/live-daemon harnesses cover real transport.

## Result

All 72 timed processes exited 0: three samples for each of 12 cases and each revision, interleaved before/after within each case. Every process painted six genuine local chat rows and recorded zero renderer console errors. Healthy and dead-device screenshots were opened and inspected: full title band, sidebar list, composer and side panel are present; no empty or blocked window. A preliminary one-sample sweep passed before the timed run; its timings, including the first binary launch, are excluded below. Each timed process has a fresh temporary profile. Binary/filesystem caches are warm; these are not post-install cold-start numbers.

`processSpawnToUsableMs` starts immediately before spawning Electron and ends on the renderer-ready signal. It includes Electron startup, window creation, navigation, JS loading/parsing, React mount, layout and paint. `navigationStartToUsableMs` uses the browser performance clock. Readiness requires the local RootStore and selected project to be ready, real visible chat rows whose ids exist in that project, and two further animation frames. Screenshot capture happens after readiness and is excluded from that clock.

This measures an **isolated full renderer in Electron**, not the packaged Clowdy main process, daemon startup, installation/update checks or real preload/IPC wiring. Local service startup is not silently included.

### Median milliseconds

| Added RTT | Device | Electron spawn → usable, before → after | Navigation → usable, before → after | RootStore → usable, before → after |
| --- | --- | --- | --- | --- |
| 0 | Healthy | 606.9 → 606.1 | 359.9 → 352.3 | 177.1 → 171.3 |
| 0 | Slow | 569.8 → 581.7 | 336.7 → 339.2 | 163.1 → 157.6 |
| 0 | Dead | 591.7 → 712.2 | 345.4 → 395.4 | 163.0 → 166.1 |
| 0 | Stalled | 613.4 → 619.9 | 346.9 → 348.6 | 163.2 → 165.7 |
| 80 | Healthy | 632.2 → 627.0 | 363.1 → 368.3 | 173.3 → 173.8 |
| 80 | Slow | 652.9 → 645.3 | 370.6 → 372.1 | 165.3 → 165.5 |
| 80 | Dead | 640.2 → 667.0 | 361.4 → 378.8 | 168.5 → 169.1 |
| 80 | Stalled | 646.6 → 647.0 | 365.3 → 361.1 | 170.3 → 164.7 |
| 250 | Healthy | 650.9 → 648.1 | 369.7 → 362.6 | 163.3 → 167.4 |
| 250 | Slow | 632.1 → 658.8 | 357.4 → 384.6 | 161.6 → 167.8 |
| 250 | Dead | 647.6 → 625.3 | 385.3 → 374.1 | 168.0 → 171.2 |
| 250 | Stalled | 602.3 → 599.5 | 349.2 → 343.0 | 166.5 → 161.7 |

There is no demonstrated startup speedup. The local list remains independent of a device still resolving: slow/dead/stalled devices are still opening when local readiness is signaled. RootStore-to-usable medians stay 158–177 ms rather than waiting 800/1200/1500 ms. Process/navigation variation includes ordinary machine load; three samples do not establish a small regression or improvement.

Screenshot evidence from the timed sweep is in the folder recorded as `scratch` in `remote-ui.json`, including `after-healthy.png` and `after-dead.png`. The first sweep's corresponding screenshots were inspected directly as well. No product UI code changed.

## Reproduce

After dependencies and generated i18n/icons are available, build separately from `apps/desktop` (required by observing-components):

```sh
NODE_ENV=production bun ../../.briefback/runtime-speedup/tools/remote-ui-build.ts c545b5c3fa44cf32839a261ddf715245b921a88a /tmp/clo959-ui-before
NODE_ENV=production bun ../../.briefback/runtime-speedup/tools/remote-ui-build.ts current /tmp/clo959-ui-after
```

Both builds exited 0. Vite emitted existing PostCSS/ruleset, large-chunk and dependency-eval warnings; they did not produce renderer console errors. Output goes only into the named scratch folders. Then run from the worktree root:

```sh
UI_SAMPLES=3 bun .briefback/runtime-speedup/tools/remote-ui-run.ts /tmp/clo959-ui-before /tmp/clo959-ui-after /tmp/clo959-ui-final.json
```

The controller serves the bundles from a temporary loopback port, starts each Electron with a separate profile, removes each profile after exit, stops its server, and preserves screenshots/JSON. It does not start the Clowdy application or a development app server. Source hashes and raw samples are in `remote-ui.json`.

## Final source validation

After the median comparisons, resume was wrapped in an action and gained a conditional retry for agent metadata that is not ready. These recovery-only changes do not run in the initial-startup UI harness. A final current fixture sweep after both fixes exited 0, retaining zero snapshot reads, one 307-byte replay event, six peer/project field changes and one required changed-list render; unchanged reconnect and equal full-resync list renders stay zero. Its four input hashes and every cell are recorded as `finalValidation` in `remote-measurement.json`. The original three-sample medians are retained rather than mixing in this validation run.
