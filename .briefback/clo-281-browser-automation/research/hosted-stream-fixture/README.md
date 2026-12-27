# Hosted stream fixture (CLO-1013)

Compares the current hosted-preview frame path with a compositor-pushed stream on one disposable Chromium. This is a daemon-level measurement: no relay, no Electron UI, no network between daemon and viewer.

## Setup

- Image: `clo1013-bench-chromium`, built from [`../headless-web-fixture/Dockerfile`](../headless-web-fixture/Dockerfile) (Debian 12 arm64, Chromium Headless Shell 156.0.8078.159), run with the same flags as the existing probe: `--network none`, `--cap-drop ALL --cap-add SYS_CHROOT`, `no-new-privileges`, the Playwright v1.58.2 seccomp profile (sha256 checked), `--shm-size 256m`. Chromium's namespace sandbox stays on. Verified: `probe.mjs --user-namespace-sandbox` passes in this image.
- Host: Docker under OrbStack on an Apple-silicon Mac, 12 vCPU VM, other containers running, load average about 9–10 during the runs. CPU readings are noisy: repeated uncapped motion runs gave 59–61% Chromium CPU.
- Live Docker 1/2 containers and the user's devices were not touched.
- Viewport 800×600 for both paths, `--hide-scrollbars` (without it the page scrollbar trims the visible rect to 785×585 on the poll path only).
- Page: 400 paragraphs of Liberation Sans text (about 400 KB of glyph edges per frame). Modes: idle (`/page`), scroll (`?scroll=1`, indicator follows scrollY), motion (`?motion=1`, a rAF box moves continuously), click (`?click=1`, indicator toggles per click), click-motion, and slow (click + motion, viewer delays 200 ms per frame).

## Paths

- **poll (current shape):** per frame, `Target.getTargetInfo`, `Page.getNavigationHistory`, `Page.getLayoutMetrics`, `Page.captureScreenshot` (JPEG q65, clip, scale 1), JSON reply with base64 JPEG. Viewer waits 350 ms after each request settles. Measured bytes are the viewer socket's `bytesRead`, so HTTP headers and JSON are included.
- **stream (candidate):** `Page.startScreencast` (JPEG q65, 800×600, everyNthFrame 1). Each `Page.screencastFrame` is acknowledged with `Page.screencastFrameAck` at once. Only the newest frame is kept in one slot. The slot goes to the viewer as a binary WebSocket message (12-byte header: u32 sequence, f64 capture time, then the raw JPEG). The viewer sends an application-level ack per frame, and that ack gates delivery. Input (`click`, `wheel`) is a separate message dispatched at once, with no frame ack in its path. `--maxfps=N` is an optional cap.

The daemon and viewer run in one Node process over loopback, so timings share a clock. In-process decode (jpeg-js, pure JavaScript) shares the event loop with the daemon: this inflates the stream tails in click-motion.

## Commands

```sh
fixture=.briefback/clo-281-browser-automation/research/hosted-stream-fixture
export CLO1013_SCRATCH="$(mktemp -d)"
mkdir "$CLO1013_SCRATCH/seccomp"
curl --fail --location --output "$CLO1013_SCRATCH/seccomp/playwright-seccomp.json" \
  https://raw.githubusercontent.com/microsoft/playwright/v1.58.2/utils/docker/seccomp_profile.json
printf '%s  %s\n' cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849 \
  "$CLO1013_SCRATCH/seccomp/playwright-seccomp.json" | shasum -a 256 -c
printf '{"private":true}\n' > "$CLO1013_SCRATCH/package.json"
(cd "$CLO1013_SCRATCH" && bun add --exact ws@8.23.4 jpeg-js@0.4.4)
docker build --tag clo1013-bench-chromium "$fixture/../headless-web-fixture"
sh "$fixture/matrix.sh" "$CLO1013_SCRATCH/results.jsonl"
node "$fixture/summarize.mjs" "$CLO1013_SCRATCH/results.jsonl"
sh "$fixture/run.sh" stream motion --duration=5000 --maxfps=15
```

The matrix appends one JSON record for each successful run and stops on the first command failure. Benchmark dependencies live in the temporary folder.

## Results

Means over repetitions (idle, scroll, motion: 3 reps; click, click-motion, slow: 2 reps; one failed baseline scroll rep was rerun twice, with 330 and 324 KB/s). Results in [`results-matrix.jsonl`](results-matrix.jsonl).

| Scenario | Path | Viewer KB/s | Frames/s | KB per frame | Chromium CPU % | Harness CPU % |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| idle (10 s) | poll | 320 | 2.6 | 124 | 7.5 | 2.1 |
| idle (10 s) | stream | 9 | 0.1 | 92 | 0.4 | 3.1 |
| scroll (5 s) | poll | 324 | 2.5 | 128 | 18.0 | 5.0 |
| scroll (5 s) | stream | 1013 | 10.6 | 95 | 29.4 | 7.4 |
| motion (5 s) | poll | 294 | 2.4 | 124 | 22.6 | 2.4 |
| motion (5 s) | stream | 5514 | 59.8 | 92 | 67.5 | 11.3 |
| motion (5 s) | stream, cap 15 fps | 1365–1386 | 14.5–14.8 | 92 | 60–63 | 8–9 |

Click to updated frame and input round trip (20 clicks, 2 reps; click-to-frame is viewer arrival, decode excluded):

| Scenario | Path | Click → frame p50 / p90 (ms) | Input RTT p50 / p90 (ms) | JPEG decode p50 (ms, jpeg-js) |
| --- | --- | ---: | ---: | ---: |
| click, idle page | poll | 59 / 73 | 8 / 16 | 38 |
| click, idle page | stream | 32 / 39 | 9 / 12 | 29 |
| click, motion | poll | 86 / 95 | 10 / 18 | 34 |
| click, motion | stream | 48 / 168 | 4 / 145 | 16 |
| slow viewer (200 ms/frame), motion | poll | input in flight with a capture: n/a | 9.5 / 44 | n/a |
| slow viewer (200 ms/frame), motion | stream | n/a | 3.5 / 4.8 | n/a |

Slow viewer, stream: 481 frames captured in 8 s, 439 replaced before send (the slot held the newest), 5 frames per second delivered. Capture to viewer receipt: p50 7 ms, p90 9 ms. This measures receipt, not processing, so it understates the age a user sees by roughly the 200 ms processing delay.

Framing: the poll reply's base64 adds 33.5% to the JPEG bytes, measured from the reply body. The stream adds 12 bytes per frame plus WebSocket framing (2–10 bytes), under 0.02% at this frame size. Wire totals in the table include HTTP headers on poll.

## Interpretation

- Idle: the stream sends nothing while the page is static (one frame at connect). Poll pays about 320 KB/s and 7.5% Chromium CPU for the same picture.
- Click: the stream's click-to-frame is about half of the poll's, because it does not wait for a capture call and the next poll tick.
- Input: the slow-viewer case separates them. Poll input waits behind an in-flight capture (p90 44 ms). Stream input stays under 5 ms while frames back up.
- Per frame, Chromium's cost in the stream is about 10 ms (60% CPU at 60 fps), versus about 90 ms for a poll capture (22.6% at 2.4 fps). The stream costs more CPU in total while the page is moving, since it captures every paint.
- Motion is bandwidth-dominant: uncapped, JPEG passthrough is 5.5 MB/s (about 44 Mbit/s). A 15 fps cap brings it to 1.4 MB/s (about 11 Mbit/s), but Chromium's CPU stays near 60%, because the compositor still produces and acks each frame. A cap saves bytes, not capture CPU.

## Confidence and limits

- Single host, loopback, one page and viewport. Three repetitions for idle, scroll and motion; two for click, click-motion and slow. Uncapped motion Chromium CPU was 59–61% in repeats and 67% as a three-rep mean, so treat CPU figures as roughly ±5 points; the host was loaded.
- Decoding is jpeg-js in JavaScript, so decode times are not representative of a browser's native decode. Both paths use the same JPEG settings, so decode cost does not separate them. The codec question needs a real viewer decoder.
- The viewer decodes in the same event loop as the daemon. This inflates the stream's click-motion tail (input p90 145 ms, click-to-frame p90 168 ms) and should be re-measured with the decoder in a worker or a browser viewer.
- Not measured: relay, network, a real viewer UI, JPEG encoder variants, a video codec, or the `maxFramesInFlight` and `sendLastFrame` options that the tot docs list (not tried on Chromium 156).
- One rep of the matrix failed (poll scroll, rep 3, `socket hang up` from an unhandled input post). Two reruns succeeded.

## Next small production change

Replace the frame reply in `apps/daemon/src/browser/hosted.ts` with the screencast push for the web viewer only, keeping `frame` as the fallback:

1. Start `Page.startScreencast` when a viewer attaches, stop it on detach, and acknowledge each `screencastFrame` at once.
2. Keep one pending frame per viewer, ack the viewer per frame, and cap at a fixed fps (15 is a candidate from this data).
3. Send the JPEG as binary, with input on the same socket but not gated by frame acks.

Before that, measure the candidate's Chromium CPU with the cap in place (for example, `everyNthFrame` or stopping the screencast when the viewer is slow). The data says a cap does not lower capture cost, so this is the open question for CPU.
