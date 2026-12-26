# UI runtime measurements (CLO-958)

## Scope and decisions

The stage preserves the geometry, colors, durations, arc-length range, shimmer band, three-piece working loader,
and composer border. Decorative perpetual effects now share a 12 Hz clock rather than drawing on each 120 Hz display
frame. This is an intentional temporal difference: the same keyframes are sampled, so motion is less smooth. A compositor-only
prototype retained continuous motion but did not meet the energy target: GPU process CPU remained approximately 16–18%
against 24–28% before. The final measurement below states the real improvement; it does not claim 10x.

The clock pauses offscreen and in hidden windows, and reacts to reduced-motion changes. The composer ring keeps its existing
five-degree steps, synchronized to the same 12 Hz boundaries; it now also respects reduced motion and intersection visibility.
The status halo uses scale/opacity, the spinner's travel rotates an HTML layer, and the working loader uses HTML transform
layers with the original SVG paths instead of translating SVG paths (which forced layout).

Finished markdown blocks were already memoized by Streamdown. Parsing microbenchmarks did not establish a meaningful hotspot,
so no parser rewrite, highlight cache, message virtualization, or store change was introduced. Traces instead identified forced
layout while code/table scrollbars mounted: disabled stick-to-bottom hooks read geometry, then each scroll chrome read after
the preceding one wrote. Unconfigured scrollports now skip stick refs, and initial chrome reads are batched before writes.

Streaming profiles also established native layout of the long answer as a bottleneck. Prose, headings, code blocks and table scroll
wrappers now use offscreen `content-visibility` while the answer grows. Their fallback sizes are measured in batches,
not estimated. Mutation observers refresh changed skipped blocks; visible blocks update their exact fallback through ResizeObserver without forcing layout. Width/font changes first clear containment for a normal-layout frame, then refresh measurements, and completion/unmount
restores the original inline styles. Lists, media, and Mermaid keep normal layout. The initial prototype was rejected: skipped prose reported stale heights during resize, and containing a table's outer plate changed margin collapse. The accepted implementation waits for fresh layout on resize and contains the table's existing scroll wrapper instead.

The browser geometry check compares contained boxes to fully rendered boxes, then switches chats from the middle of the
answer, resizes, and completes it. It found a pre-existing reading-position bug in the frozen original build (block 80
returned as block 109). The stream now remembers an intact scroll layout and keeps its saved anchor through the first
300 ms of lazy highlighting layout, canceling immediately on input. The final check returns to block 80 within
0.12 px of its saved offset, has less than 0.4 px block height/position deltas, and removes all containment on completion.

Daily `./clowdy dev` builds now use production React without minification or opaque CSS class names. Use
`CLOWDY_REACT_DEV=1 ./clowdy dev` for React warnings. See [the isolated React comparison](ui-react.md) and
[scrolling investigation](ui-streaming.md). These were self-reviewed; the parent assigns independent review.

## After the merge: 24 Hz

The parent raised the clock to 24 Hz. The 12 Hz figures below are the stage's own. Untraced process CPU of the merged build, two interleaved 3-second samples each, in percent of a core:

| Window | Rate | Renderer | GPU process |
| --- | --- | --- | --- |
| Agent working | before | 40.8, 41.0 | 49.2, 48.6 |
| | 12 Hz | 13.3, 14.4 | 10.4, 11.3 |
| | 24 Hz | 19.9, 10.9 | 15.7, 10.3 |
| | 40 Hz | 19.5, 20.7 | 18.5, 20.3 |
| | display rate | 41.4, 44.3 | 44.0, 47.6 |
| At rest | before | 12.6, 23.3 | 19.2, 20.4 |
| | 12 Hz | 8.2, 16.3 | 9.3, 9.6 |
| | 24 Hz | 12.9, 12.8 | 13.1, 13.1 |

A window at rest did not get dearer: the higher paint rate of the traced run does not show in its CPU.

Final build (`2324c1145`), three interleaved pairs of the stage's scenarios (`tools/ui-paired-bench.mjs`, 2-second samples, medians) and three of process CPU:

| | Before | After |
| --- | ---: | ---: |
| Switch to another chat, to the second frame | 1,076 ms | 204 ms |
| Input while an answer streams, to the second frame | 92 ms | 41 ms |
| Animation frames a second while streaming | 32 | 84 |
| Animation frames a second while typing and streaming | 29 | 72 |
| Main-thread work while an agent works | 431 ms/s | 192 ms/s |
| Renderer CPU, agent working / idle | 42 % / 15 % | 20 % / 14 % |
| GPU process CPU, agent working / idle | 50 % / 22 % | 16 % / 14 % |

"Before" is `./clowdy dev` as it was, with React in development mode.

Idle main-thread work without tracing rose from about 72 to 94 ms a second: the shared clock runs on the main thread, where the compositor ran some effects before. The traced run shows the opposite (343 to 162 ms/s), because tracing charges for every frame drawn.

## Reproduce

Use a worktree, `bun install --frozen-lockfile`, and `bun run --cwd packages/icons build`. Build each snapshot from
`apps/desktop`, preserving the original source/build for comparison:

```sh
CLOWDY_DEV_RENDERER=1 NODE_ENV=development /opt/homebrew/bin/node ../../node_modules/vite/bin/vite.js build --config vite.config.ts --outDir /tmp/clowdy-ui-speedup/before-build --minify=false
CLOWDY_DEV_RENDERER=1 NODE_ENV=production /opt/homebrew/bin/node ../../node_modules/vite/bin/vite.js build --config vite.config.ts --outDir /tmp/clowdy-ui-speedup/after-build --minify=false
```

Serve the two static builds on 5396 and 5397 with ordinary local static servers. The preserved original snapshot is
`/tmp/clowdy-ui-speedup/react-dev`; final snapshot and results are listed below. Run `tools/ui-window.cjs` with Electron
from the repository root. It opens its own window, uses a fresh temporary user-data folder, disables background throttling,
and exposes CDP on 9398. It never starts a daemon. No live app, checkout, production data, or cloud was loaded.

```sh
node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .briefback/runtime-speedup/tools/ui-window.cjs
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-stream-bench.mjs 9398 /tmp/ui-before 3000 3 idle,working,streaming,switching,typing 'http://127.0.0.1:5396/?fixtures=static&chat=c-1'
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-stream-bench.mjs 9398 /tmp/ui-after 3000 3 idle,working,streaming,switching,typing 'http://127.0.0.1:5397/?fixtures=static&chat=c-1'
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-paired-bench.mjs /tmp/ui-paired 9398 3000 3
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-cpu-bench.mjs /tmp/ui-cpu.json
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-effects-bench.mjs /tmp/ui-ablations 3 2 'http://127.0.0.1:5396/?fixtures=static&chat=c-1'
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-visual-check.mjs /tmp/ui-screenshots
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-motion-check.mjs
# Seed history without timing, then verify scroll geometry and restoration
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-stream-bench.mjs 9398 /tmp/layout-setup 3000 0 idle 'http://127.0.0.1:5397/?fixtures=static&chat=c-1'
/opt/homebrew/bin/node .briefback/runtime-speedup/tools/ui-stream-layout-check.mjs
```

The shell's first `node` may be Bun's compatibility shim; the explicit Node binary avoids that. Run only one benchmark
at a time. The two streaming runs use identical generated history: two chats, 24 turns each, 72 code fences and 72 tables
per chat; the live answer has 50 code/table sections and receives updates every 40 ms. Switching alternates those chats
every 350 ms. Typing uses real CDP input while the same stream runs, and records input-to-two-animation-frames latency.
Counts and typed character totals accompany rates: a loaded renderer can process fewer interval callbacks. The idle case
finishes all synthetic project/activity runs and clears their pending-work flags; the working case restores them and runs the selected chat.

`Profiler`, `Tracing`, and `Performance.getMetrics` are captured together. Trace sums/counts are restricted to the metric
start/end timestamps. Trace style/layout are reported separately because Chromium's `RecalcStyleDuration` includes substantial
native layout time for this workload. RAF FPS describes main-thread responsiveness; DrawFrame FPS describes compositor draws.
At idle, fewer draws are beneficial. CPU is measured separately, without tracing/profiling, using cumulative CDP
`SystemInfo.getProcessInfo` CPU times divided by elapsed wall time (100% is one core). It is process CPU, not GPU utilization.

## Final measurements

Final snapshot: `/tmp/clowdy-ui-speedup/delivery-ui`. Original: `/tmp/clowdy-ui-speedup/react-dev`, built from `c545b5c3fa44cf32839a261ddf715245b921a88a`. Three interleaved pairs, 3 seconds per scenario, on macOS 27.3 / Apple M2 Max / Electron 45.2.1 / Node 26.14.0; 1440 × 868 CSS pixels at DPR 2 on a 120 Hz display. Other work on this machine can affect timings. Medians below are deliberately not rounded into a 10x claim.

Each cell is before → after. Style/layout/paint/script are milliseconds of work per second; draws are compositor frames per second. Main FPS comes from RAF callbacks, not presented content frames.

| Scenario | Main FPS | Draws/s | Style ms/s | Layout ms/s | Paint ms/s | Script ms/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |

| Chat at rest | 120.1 → 119.7 | 120.1 → 12.3 | 6.6 → 9.4 | 0.0 → 0.0 | 6.0 → 14.3 | 10.6 → 11.7 |
| Agent working | 120.0 → 119.8 | 120.3 → 23.0 | 18.5 → 13.0 | 22.5 → 1.4 | 43.2 → 12.9 | 9.8 → 9.3 |
| Long answer streaming | 33.0 → 80.6 | 120.1 → 117.5 | 61.7 → 87.3 | 294.1 → 160.1 | 28.9 → 19.2 | 146.8 → 124.2 |
| Switch long chats | 14.6 → 22.9 | 120.4 → 53.3 | 69.0 → 113.6 | 49.2 → 75.6 | 12.2 → 29.2 | 636.5 → 582.8 |
| Type during stream | 28.2 → 72.9 | 120.1 → 117.2 | 74.2 → 99.5 | 288.9 → 153.4 | 28.7 → 20.4 | 167.3 → 140.9 |

The streaming timer processed a median 54 → 75 updates per sample; typing processed 53 → 74 stream updates and 16 → 23 inputs. Switching processed 5 → 8 switches per sample. Median input-to-two-RAF latency was 84.7 → 38.3 ms (2.2x); switch-to-two-RAF latency was 1067.8 → 191.3 ms (5.6x). The faster build performs more work per second, so higher style/paint rates while switching are not a per-switch regression. These are not instant interactions. Idle draws fall substantially, but this traced run does not establish an idle CPU/paint improvement: its paint rate increased, and the effect was not hidden from the table.

Raw paired traces, profiles and metrics: `/tmp/clowdy-ui-speedup/delivery-complete/` (deleted since). Compact rows are committed in `ui-metrics.json` (in history, at 4baa0d63c). The earlier `paired-final` and `delivery-paired` captures are superseded. The final working/streaming/typing cases mount a real Spinner from each existing unminified bundle; the default fixture has no Spinner. The helper reads bundle export mappings and mounts the real React component, including its production hooks; it does not recreate the animation or modify either snapshot. Idle and switching hide this specimen.

### Untraced working-window CPU

Three interleaved 5-second samples, after a fresh navigation and 1.5-second settle for each. These are process CPU percentages, where 100% is one core, not GPU hardware utilization.

| Process / metric | Before | After | Improvement |
| --- | ---: | ---: | ---: |
| Renderer CPU | 35.83% | 14.88% | 2.4x |
| GPU-process CPU | 34.83% | 11.27% | 3.1x |
| Main-thread task work | 266.3 ms/s | 113.5 ms/s | 2.3x |

The 10x CPU/GPU goal was not reached. Continuous compositor motion still kept GPU-process CPU too high in the prototype; sampling at 12 Hz substantially reduces it while preserving shapes and timing. Making motion still coarser was not pursued. Direct stroke-dasharray keyframes, a static arc, and copies of the CSS effects sampled as plain Web Animations did not materially improve the complete-fixture probe, so none was shipped. Compact probe samples are in the metrics JSON. Earlier CPU captures without the explicit Spinner specimen are superseded and must not be used as the final result. Raw CPU samples: `/tmp/clowdy-ui-speedup/cpu-complete.json`.

### Validation and appearance

- `bun install --frozen-lockfile` completed; icons built locally
- App focused tests: Markdown, StreamView, composerRing, CornerMascot — 179 passed
- Components focused Scrollable tests — 4 passed
- App, components and desktop typecheck passed
- App/components lint passed; desktop lint passed with four pre-existing informational regex-escape notices in unrelated scripts
- Ten committed benchmark/verification/helper scripts passed Node syntax checks; formatted with Biome
- Browser motion checks passed live sampling, reduced motion, hidden windows, offscreen effects and display-none hide/show restoration
- Browser geometry checked scroll height, every contained block, chat return, growth while reading above, width changes and completion cleanup
- Self-review only; no full suite, production-data run, Windows check or independent review in this stage

All four full-window screenshots were opened and inspected: `/tmp/clowdy-ui-speedup/screenshots-complete/{before,after}-{light,dark}.png`. They cover Spinner, Shimmer, StatusDot, composer ring, CornerMascot and the three-piece working loader. Shapes, colors and layout match; the halo is approximated with a scale/opacity layer, and perpetual motion intentionally advances at 12 Hz. Mascot decorative glyphs vary between navigations; the screenshot helper normalizes composer text to the same draft. No numeric typography was changed.

No changes outside this stage's ownership are required. Remaining work is independent review, parent integration and the combined final gate; further work is needed to reach a measured 10x and truly instant switching. The pre-existing `bun.lock` version change in this worktree is excluded from delivery.

### Animation ablations

Frozen original build, three repeats of 2 seconds per case, fresh navigation each time. An actual Spinner specimen is mounted as above. Values are medians in ms/s. Each row disables only that effect; these marginal differences overlap and cannot be added into percentage shares. Chromium's metric style duration includes native layout for this workload. Task time includes profiling overhead and is not process CPU.

| Disabled effect | Style metric | Layout metric | Paint | Draws/s |
| --- | ---: | ---: | ---: | ---: |
| None | 38.6 | 18.7 | 45.4 | 119.9 |
| Spinner | 29.8 | 20.1 | 44.8 | 119.8 |
| Shimmer | 36.3 | 20.5 | 38.0 | 120.0 |
| StatusDot | 30.4 | 19.2 | 35.8 | 119.7 |
| Working loader | 38.6 | 1.1 | 48.5 | 120.1 |
| 1 s clocks | 40.5 | 20.3 | 47.7 | 119.5 |
| CornerMascot | 36.7 | 15.0 | 39.6 | 105.8 |
| Composer ring | 39.8 | 19.7 | 42.1 | 119.6 |
| All | 1.4 | 0.8 | 3.7 | 12.5 |

Disabling the working loader removes about 17.7 ms/s of native layout; Shimmer removes about 7.4 ms/s of paint, StatusDot about 9.6 ms/s of paint, and Spinner about 8.8 ms/s of the style metric. Other effects still keep draws near display rate. Clock changes are below the noise of this experiment; no clock rewrite was justified.

Raw traces/profiles: `/tmp/clowdy-ui-speedup/ablations-verified/`. CSS animation names are recorded and assertions verify the targeted names disappear. A separate JavaScript suppression check (`ablations-js-verified`) confirms 35–36 ring writes and 3 one-second clock callbacks were blocked in the relevant cases. Earlier ablation captures lacked `Page.enable`, so their new-document hooks did not run; they were discarded. The committed tool enables Page, uses a unique navigation token, reapplies/validates CSS, and verifies JavaScript suppression counters.
