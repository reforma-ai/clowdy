# CLO-1025 hosted browser performance through the enrolled relay

Measured 2026-12-27 on revision `7b2073702` (`kachurun/devices`, HEAD when the series started). Series 2 is the reported result.

## What was measured

Real `HostedBrowserPage` + `HttpTransport` in a hidden Electron client, talking through a disposable enrolled backend and worker (the CLO-1017 relay pattern) to a real sandboxed Chromium 156 headless shell in an own container. Page: fixed 25-line text page with a red/blue indicator at 5%/5% that toggles on every click. Client viewport: 650 px wide panel (stream auto-size; the legacy path renders its fixed capture at 785x600).

Two paths, each with and without a known link delay:
- `stream`: the shipped `hosted-browser-stream` path.
- `legacy`: HTTP polling (no `hosted-browser-stream` capability).
- Delay: `link.mjs` on the host adds a fixed one-way delay to every chunk in both directions (150 ms each way, so about 300 ms RTT added). This models network latency, not throttling: no bandwidth cap, no loss, and it does not delay the viewer.

Per run: 10 clicks, one at a time with a seeded random 300–700 ms gap, then a 5-click burst at 60 ms spacing. Input-to-visible = `performance.now()` before the synthetic click on the image until a `requestAnimationFrame` sample of the indicator block shows the expected colour (same clock both ends, rAF quantisation about 16 ms). Frames delivered = frame records from the panel transport. Presented = distinct image `src` sampled at rAF. Bytes = host link log between the timed phase start and end, plus the 2 x delay tail.

## Commands

From the pinned snapshot (`/tmp/clo1025-snapshot/7b2073702`, `git archive` of 7b2073702 with the generated `packages/icons/dist` and copy-on-write `node_modules` added):

```sh
CLOWDY_VITE_CACHE_DIR=/tmp/clo1025-vite-cache bun .briefback/clo-281-browser-automation/remote-next/performance-relay/vite.mjs   # host Vite on 5489
sh .briefback/clo-281-browser-automation/remote-next/performance-relay/series.sh   # 3 interleaved reps x 4 configs
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/summarize-clo1025.mjs
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/timeline-clo1025.mjs stream-d150-r1
```

One run is `bun .../measure.mjs --mode=stream|legacy --delay=0|150 --rep=N --clicks=10 --burst=5`. It starts `link.mjs` (host 5491 to 5591), a container from `clo1015-chromium-bun` (cap-drop ALL, SYS_CHROOT, no-new-privileges, the Playwright seccomp profile, 256m shm, repo mounted read-only, published 127.0.0.1:5591 and 127.0.0.1:5592 only), then the hidden Electron client through `apps/desktop/scripts/screenshot.ts`.

Ports and names are own resources: Vite 5489, link 5491, bridge 5591, evidence 5592, containers `clo1025-<mode>-d<delay>-r<rep>`. The CLO-1017 fixtures (5389–5392, `clo1017-*`) were not touched.

## Sample counts and load

- Series 2: 12 runs (stream and legacy, delay 0 and 150, 3 reps each), 10 clicks + 5 burst per run. All 12 exited 0.
- Smoke runs (`runs/smoke`, `runs/smoke-v2`) are excluded from results.
- `runs/series1-prelim` holds the first pass: stream rows only usable, and the legacy rows failed in the probe ("no sized frame": the legacy image is `data:image/jpeg`, not `blob:`, and the legacy frame recorder was missing). Not used for conclusions.
- Host load (1-minute) fell during the series: about 26 on the first run to about 6 on the last (12 vCPU host; other containers and agents running). Runs are interleaved so drift spreads across configs, but the first reps ran under heavier load.

## Results (series 2, median of 3 runs)

| Config | Visible p50 ms | Visible p90 ms (per-run range) | Delivered frames per run | Page clicks received | Link downstream KB per run | Frame size |
| --- | --- | --- | --- | --- | --- | --- |
| stream, delay 0 | 34.0 | 44.3 / 243.1 / 37.4 | 15 | 15/15 in order (3 of 3 runs) | 815 | 650x601 JPEG, 55.6 KB binary |
| stream, delay 150 | 332.2 | 335.9 / 351.5 / 336.4 | 12 | 14/15 (3 of 3 runs), in order, no gaps | 706 | 650x601 JPEG, 60.3 KB binary |
| legacy, delay 0 | 68.6 | 94.6 / 98.0 / 90.7 | 23–26 | 15/15 in order (3 of 3 runs) | 1,896–2,054 | 785x600 JPEG as base64, 80.9 KB |
| legacy, delay 150 | 504.1 | 761.1 / 607.5 / 699.9 | 20–22 | 11–12/15, in order, no gaps | 1,580–1,738 | 785x600 JPEG as base64, 80.9 KB |

Per-run values, controls, acks, HTTP requests, timelines and link logs: `results-clo1025.jsonl`, `summary-clo1025.txt`. The raw output of each run went to `runs/`, which is not in the repository. A new run of `series.sh` creates it again.

## Findings

1. A 150 ms one-way delay adds about 300 ms to click-to-visible on the stream path (p50 34 to 332 ms). The legacy polling path goes from 69 to 504 ms.
2. Clicks are lost under delay, and the cause is in the panel, not the relay. The stream viewer keeps one `queued` action and one `busy` flag (`packages/app/src/features/browser/hostedStreamViewer.ts`, lines about 110–165 and 316–353). A click that arrives while a control is in flight replaces the queued click. Clicks 12–15 of a 60 ms burst were reduced to two controls. The legacy path has the same single-slot behaviour (`HostedBrowserPage.tsx`, `send`).
   - Clicks at 300–700 ms spacing rarely collide with one round trip without delay. The burst does collide with a 300 ms RTT, and that is when the loss shows.
   - Burst "final latency" in the delayed rows is not reliable: the colour check can match an intermediate state, because the page received 14 of 15 clicks.
3. One discrepancy is unexplained. In the stream delay-150 runs, the panel recorded 13 control messages but the page counted 14 clicks, in order with no gaps. Nothing here shows where the extra click came from. Not resolved; the worker or panel path would need a targeted trace.
4. Legacy polling transfers more per click. It returns a full 785x600 JPEG as base64 for every poll and every click reply, and it polls on a timer while idle. The stream sent one 650x601 binary frame per visible change in this click-only test. Idle bandwidth was not measured.
5. The 316 ms "as-shipped poll" baseline from CLO-1018 is not the current legacy behaviour. The current `HostedBrowserPage` clears its idle timer when a click arrives, so a click waits only for any in-flight poll. The measured legacy p50 is 69 ms with no delay.

## Limits and what remains unchecked

- Click-driven only: no continuous motion or scroll in this series. Frame rates here are click-driven, not throughput.
- Presented frames are rAF samples of `src` changes; intermediate frames can be missed.
- Viewports are not identical: stream frames are 650x601, legacy frames are 785x600 natural size, so bytes per frame are not directly comparable.
- The delay models one-way latency on a local host link, not a real network, bandwidth throttling or loss. No viewer-side delay case.
- Single loaded host, n=3 per config, one loopback worker. Tails (the 243 ms stream p90 in run 2) are low confidence.
- The unexplained 13-versus-14 control count (finding 3) is open.
- Not checked: real old-worker binary, physical device enrollment, cloud or WAN path, CPU, idle bandwidth, keyboard and pointer input beyond clicks, and any product fix for the single-slot queue.

## Accounting follow-up (2026-12-27, same pinned revision 7b2073702)

This corrects parts of the findings above. The series-2 rows and logs are unchanged. The accounting runs use new tags (`acct-`, `ptr-smoke-`) and their own results file, `results-clo1025-accounting.jsonl`.

What changed in the fixture (no product code): the client logs every stream control sent (`id`, action, phase, x, y, revision, with `performance.now()`), every JSON `control-result` and `ack`, the open reply's `keyboard` and `pointer` flags, and legacy HTTP input requests and replies. The page reports each trusted click's position (`x`, `y`, `innerWidth`), so the panel's send and the page's receipt can be matched to one input. Input k is dispatched at x = 0.10 + 0.05*(k-1), y = 0.10 (fractions of the image), so every input has its own position. The probe settles to a fixed deadline, lastDispatch + 4000 ms, and does not use parity or a tail. Series-2 fixture and probe copies are in `series2-provenance/`.

Commands (from the pinned snapshot, `/tmp/clo1025-snapshot/7b2073702`, with host Vite on 5489):

```sh
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/measure.mjs --mode=stream --delay=150 --rep=1 --tag=acct- --results=results-clo1025-accounting.jsonl --clicks=10 --burst=5 --settle=4000
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/measure.mjs --mode=legacy --delay=150 --rep=1 --tag=acct- --results=results-clo1025-accounting.jsonl --clicks=10 --burst=5 --settle=4000
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/measure.mjs --mode=stream --delay=0 --rep=1 --tag=ptr-smoke- --results=results-clo1025-pointer-smoke.jsonl --clicks=3 --burst=2 --settle=2000 --input=pointer
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/account-clo1025.mjs acct-stream-d150-r1
```

Accounting output is in `accounting-clo1025.txt`; per-run probe JSON went to `runs/<id>.probe.json`, which is not in the repository.

### Stream, 150 ms one way, keyboard negotiated (`acct-stream-d150-r1`)

- Open reply: `keyboard=true`, `pointer=false`. The live stream path is in use.
- All 15 inputs were sent on the wire (15 control sends), all 15 returned `control-result` `ok`, and the page received all 15 trusted clicks, in order, with no gaps.
- The first 10 inputs were sent right after dispatch and became visible at about 350 ms (for example, input 1: dispatch 0, sent 3.1, visible 364 ms).
- The 5-input burst (dispatched 7689 to 7934 ms) was queued in the viewer's `keys` FIFO and sent one per round trip: sends at 7689.6, 8005.6, 8319.5, 8629.9 and 8941.1 ms. Each burst input was visible about 350 ms after its own send, so the fifth became visible at 9271 ms, about 1.34 s after its dispatch.
- Frames at this revision track the visible state: 15 frames delivered, the last one at 9267.7 ms. The fixed settle deadline was 11934 ms.

### The 13 vs 14 count

The earlier run's window was about 400 ms after the last dispatch. Applying that same window to this run's timeline counts 10 sequential sends plus the burst sends at or before 8334 ms: 7689.6, 8005.6 and 8319.5. That gives exactly 13 controls. The page's count of 14 was read from the evidence endpoint after the client finished, and the fourteenth burst input was sent at 8629.9 ms. So the discrepancy comes from the measurement window closing while queued inputs were still in flight. It is not a dropped input. The earlier run's raw timeline was not saved, so this is consistent with it rather than a replay of it. The new run had no loss at all.

### Legacy HTTP, 150 ms one way (`acct-legacy-d150-r1`; CLO-1029 baseline)

- Open reply: `keyboard=false`, `pointer=false`. The legacy HTTP path is in use.
- Inputs 1 to 10 were sent and answered; the page received them.
- Input 11 was dispatched during a poll and was sent at 10041 ms. Inputs 12 to 15 were dispatched while it was queued, and were never sent. The page received 11 trusted clicks.
- Pinned `HostedBrowserPage.tsx` (`send`) keeps the first queued click and discards later clicks while busy. It does not replace them, and this run shows that. The earlier claim in finding 2 that legacy replaces the queued click came from the dirty worktree, not the pinned revision, and is withdrawn.
- Visible latency from dispatch for inputs 1 to 10 was 390, 700, 546, 498, 510, 364, 739, 716, 368 and 687 ms. This is a single delayed run.

### Pointer probe (CLO-1026 preparation)

- `--input=pointer` dispatches `pointerdown` and `pointerup` on the image at the same unique positions. The probe logs the same control and result fields, so it can be pointed at a candidate that negotiates `pointer=true`.
- Smoke at the pinned revision (`ptr-smoke-stream-d0-r1`, 3 + 2 inputs): the open reply said `pointer=false`, no control was sent, and the page received no events. This is expected, because the pinned viewer has no pointer path. It validates the logging, not the pointer path itself.

### Corrections to the findings above

- Finding 2: at this revision the stream keeps every click in the `keys` FIFO (cap 32) when keyboard is negotiated, so the stream does not drop clicks under the 150 ms delay. The single-slot replacement applies only when keyboard is not negotiated, which was not tested. Legacy drops later clicks while one is queued, as shown above.
- Finding 3 (13 vs 14): explained above as a measurement-window artefact, for the stream run.
- Finding 4 about legacy replacement is superseded by the legacy result above.

### Still unchecked

- A stream run without keyboard negotiated (the single-slot replacement path).
- A candidate with `pointer=true` (CLO-1026), which this revision does not have.
- Several reps of the accounting runs; each configuration here is one run.

## Candidate pointer path, 1a40baf3e (2026-12-27)

Pinned snapshot `/tmp/clo1025-snapshot/1a40baf3e` (`git archive` of 1a40baf3e, which contains the pointer candidate 32bcbb92d and the startup-diagnostic correction on top). No dependency, icon or tooling changes against the earlier snapshot. The series data and the `7b2073702` snapshot are unchanged. The candidate results are in `results-clo1025-candidate.jsonl` and `accounting-candidate-1a40baf3e.txt`.

```sh
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/measure.mjs --mode=stream --delay=150 --rep=1 --tag=c-pointer- --input=pointer --results=results-clo1025-candidate.jsonl --clicks=10 --burst=5 --settle=4000
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/account-clo1025.mjs c-pointer-stream-d150-r1
```

### Pointer path, 150 ms one way (`c-pointer-stream-d150-r1`)

- Open reply: `keyboard=true`, `pointer=true`.
- Each input is a `pointerdown` and a `pointerup` on the image at its unique position. The panel sent 30 controls (`down` and `up` for each input), all acknowledged `control-result: ok`. The page received 15 of 15 trusted clicks, in order, at the expected positions (x = 0.10 + 0.05 * (k - 1)).
- The `up` is sent only after the `down`'s result comes back. For example, `down` sent at 7.6 ms, its result at 329.6 ms, and `up` sent at 330.2 ms. So each pointer click costs two round trips. The viewer gates the second half of the gesture on the first.
- Visible latency from dispatch, sequential inputs 1 to 10: p50 about 685 ms in this run (the first input was visible at 692.7 ms). The click path at the pinned revision was about 350 ms at the same delay. The doubling comes from the gating above.
- Burst (inputs 11 to 15, dispatched at 11069 to 11314 ms): all 10 controls sent and acknowledged. The pointer gestures went out in sequence, about 630 ms apart. The five burst inputs became visible at 11742, 12375.6, 13000.7, 13643.7 and 14275.3 ms, which is 0.67 s to 2.96 s after their dispatch.
- Settle: the last event (control result) was at 14273.5 ms, before the fixed deadline of 15314.1 ms (lastDispatch + 4000 ms).

### Click path on the candidate (control attempt, failed)

- `c-click-stream-d150-r1` timed out in the client: the candidate's `onClick` returns early when pointer is negotiated (`if (pointerSupported) return;`), so a synthetic click never reaches the viewer. This failed twice with the same result, which is the expected outcome for this binary and not a measurement. The click-path control for this comparison therefore comes from the pinned `7b2073702` results (`acct-stream-d150-r1`). The two runs are on different revisions.

### Not checked

- A candidate run with pointer not negotiated, which would give a same-revision click control.
- Drag, multi-button, and move events (only down and up are dispatched).
- Reps. This is one run per configuration.
- The double-click path: a real mouse also produces a DOM click, which the candidate ignores when pointer is negotiated. The probe dispatches only pointerdown and pointerup, so it cannot show whether a real mouse double-sends.
