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

## CLO-1018: capture thinning, native viewer and one codec

Scope and status: picture and transport measurements on the disposable fixture only. No production code was changed. Raw rows are in `results-clo1018.jsonl` (46 rows, see below) and `results-clo1018-jitter.jsonl` (8 rows); codec rows are in `codec/results-*.jsonl`. Summaries: `summarize-clo1018.mjs results-clo1018.jsonl`.

### Commands

```sh
# same pinned image as CLO-1013; the ffmpeg layer adds Debian ffmpeg 5.1.9 (libx264, libvpx)
docker build -f Dockerfile.ffmpeg --tag clo1018-bench-ffmpeg .

# node viewer: thinning (--every) against send-side cap (--maxfps) at comparable delivered fps
./run.sh stream motion --duration=5000 --every=4          # ~15 fps delivered
./run.sh stream motion --duration=5000 --every=1 --maxfps=15
./run.sh stream scroll --duration=5000 --every=6          # ~10 fps delivered
./run.sh stream scroll --duration=5000 --every=1 --maxfps=10
./run.sh stream motion --duration=8000 --slow=200 --every=4   # slow consumer

# browser viewer: a second headless Chromium decodes with createImageBitmap and reports paint times
./run.sh poll click-motion --viewer=browser --clicks=20 --jitter
./run.sh stream click-motion --viewer=browser --clicks=20 --every=1 --jitter
./run.sh stream click-motion --viewer=browser --clicks=20 --every=4 --jitter
./run.sh stream click-motion --viewer=browser --clicks=20 --every=1 --maxfps=15 --jitter

# codec, picture only: PNG capture from the fixture, then offline encode, decode and quality
docker run ... clo1018-bench-ffmpeg node /bench/codec/capture-frames.mjs --mode=motion|scroll --frames=150 --out=/out/<mode>
docker run ... --entrypoint bash clo1018-bench-ffmpeg /bench/codec/encode.sh /out/<mode> /out/enc-<mode> 15
docker run ... clo1018-bench-ffmpeg node /bench/codec/support.mjs   # WebCodecs support in this Chromium
```

`matrix-clo1018.sh` ran the first 35 rows. The run was interrupted by a session drop after row 35 (no partial row was written; the run in progress was restarted). `matrix-clo1018-resume.sh` appended the 11 missing cases and a rerun of the failed node poll-scroll rep. `matrix-clo1018-jitter.sh` added the jittered browser click rerun. Each row is one fresh disposable container.

### Measurement scope

- Producer = the Chromium that renders the fixture page (the "daemon"). Viewer = the node viewer (no decode, wire bytes) or a second headless Chromium (native JPEG decode, paint time). Harness = the Node process, which also dispatches clicks.
- Visible = the viewer's paint of a frame whose indicator colour matches the click (rAF timestamp). Click dispatch is daemon-side in both browser runs, so the viewer→daemon hop is excluded for both paths.
- Click gap: the first pass used a fixed 400 ms gap, which phase-locks clicks with the as-shipped poll's period (about 415 ms). Those rows are kept but not used for latency. The jitter rerun draws each gap from 400–800 ms.
- Codec: offline ffmpeg encode and decode of a 150-frame, 15 fps PNG sequence from the same page, with the same CSS size. Not realtime, no transport, no Chromium capture in the codec path, no browser decode. It is picture-only and not end-to-end.

### Capture thinning against send-side cap (node viewer, motion, 3 reps each; medians)

| Config | Delivered fps | Wire KB/s | Producer Chromium CPU % (per rep) | Dropped |
|---|---:|---:|---|---:|
| every1 (uncapped) | 59.7 | 5507 | 63.0 (63, 60.5, 63.7) | 0 |
| every4 | 14.9 | 1376 | 42.4 (39.8, 42.4, 74.0) | 0 |
| every1 + cap15 | 14.7 | 1357 | 87.0 (59.9, 87.0, 175.3) | 226 |
| every2 | 29.3 | 2703 | 49.1 (39.2, 49.1, 58.6) | 0 |
| every1 + cap30 | 28.2 | 2578 | 81.3 (60.6, 81.3, 139.8) | 143 |

Scroll (3 reps): uncapped 10.6 fps, 1007 KB/s, producer 27.9%; every6 1.6 fps, 151 KB/s, 17.7%; cap10 9.9 fps, 949 KB/s, 26.6%.

Read: at matched delivered fps, Chromium thinning uses less producer CPU than the send-side cap in each of the three paired reps (every4 under cap15 by 2 to 100 points). Bytes match. A cap only reduces what is sent; Chromium still captures and acks every frame. Thinning is the CPU lever, and its cost is quantisation of update timing (see the click tail below). Confidence: medium on direction (all three pairs agree), low on magnitude (host load 8–10, and the cap15 range is 60–175%).

### Slow consumer (node viewer, 200 ms per frame, motion, 2 reps)

| Config | Delivered fps | Dropped | Producer CPU % |
|---|---:|---:|---:|
| every4 | 5.0 | 79 | 32.1 |
| every1 + cap15 | 5.0 | 437 | 74.0 |

Both stay bounded to one pending frame, and input dispatch is not gated on frame acks (CLO-1013 input p90 stays under 5 ms in both). Thinning again costs less producer CPU at the same slow delivery rate.

### Visible latency with a native browser viewer (click during motion, 20 clicks/rep)

| Path | Click gap | Visible p50 / p90 per rep (ms) | Notes |
|---|---|---|---|
| poll, as shipped (350 ms settle) | fixed 400 ms (phase-locked) | 461 / 465 (rep 1), 461 / 467 (rep 2) | artefact; not used |
| poll, as shipped | jittered 400–800 ms | 283 / 446 (rep 1), 349 / 450 (rep 2) | median p50 316 |
| stream, every1 | fixed | 45 / 50 (rep 1), 61 / 63 (rep 2) | |
| stream, every1 | jittered | 27 / 31 (rep 1), 95 / 130 (rep 2) | median p50 61 |
| stream, every4 | fixed | 62 / 223 (1 rep) | p90 quantisation tail |
| stream, every4 | jittered | 69 / 97 (rep 1), 83 / 161 (rep 2) | |
| stream, every1 + cap15 | fixed | 70 / 73 (1 rep) | |
| stream, every1 + cap15 | jittered | 121 / 446 (rep 1), 105 / 635 (rep 2) | tail not explained |

Two baselines, to keep them apart:
- The 59 ms poll figure from CLO-1013 is the node viewer's click-to-receive time when the next poll starts straight after the click (no settle timer, no paint). That is the poll's best case while it is already ready.
- The as-shipped viewer waits 350 ms after each settled request, so a click waits for the next request, then a capture, decode and paint. Browser-measured visible p50 is 283–349 ms (jittered), against 27–95 ms for the stream.

Confidence: low on tails. Host load was 8–10 with other containers, and repeats differ by up to 3× on the same configuration. The p50 ordering (stream well under poll) held in every rep.

### Codec (picture only, 15 fps offline, same PNG source)

Motion (150 frames):

| Config | kbit/s | Bytes/frame | SSIM | PSNR dB | Encode CPU ms/frame | Decode CPU ms/frame |
|---|---:|---:|---:|---:|---:|---:|
| JPEG q5 per frame (reference) | 12986 | 108220 | 0.9933 | 39.7 | 14.3 | 1.7 |
| H.264 crf23, zerolatency | 650 | 5419 | 0.9997 | 53.3 | 10.8 | 0.7 |
| H.264 crf30, zerolatency | 511 | 4259 | 0.9986 | 46.6 | 8.5 | 0.7 |
| VP8 crf10, realtime | 304 | 2533 | 0.9757 | 30.1 | 250 | 0.8 |
| VP8 crf30, realtime | 327 | 2725 | 0.9852 | 32.2 | 180 | 0.9 |

Scroll (150 frames, 10 px per frame, full-frame motion, the hardest case for inter-frame coding):

| Config | kbit/s | Bytes/frame | SSIM | PSNR dB | Encode CPU ms/frame | Decode CPU ms/frame |
|---|---:|---:|---:|---:|---:|---:|
| JPEG q5 per frame (reference) | 13514 | 112614 | 0.9932 | 39.5 | 14.0 | 1.7 |
| H.264 crf23, zerolatency | 735 | 6127 | 0.9990 | 46.5 | 8.9 | 0.7 |
| H.264 crf30, zerolatency | 562 | 4685 | 0.9953 | 39.5 | 8.9 | 0.6 |
| VP8 crf10, realtime | 289 | 2411 | 0.8147 | 18.0 | 168 | 0.8 |
| VP8 crf30, realtime | 719 | 5994 | 0.8084 | 18.0 | 239 | 1.2 |

Static text frame (one frame, fidelity only): JPEG q5 SSIM 0.9934 at 108 KB; H.264 crf23 SSIM 0.9995 at 126 KB; H.264 crf30 0.9971 at 96 KB. The VP8 crf10 and crf30 outputs are byte-identical, so that setting is suspect and not used for conclusions. The per-frame CPU for the static case is one-frame noise.

Support: this headless Chromium 156 reports WebCodecs H.264 (Baseline and High) and VP8 as both decodable and encodable from a localhost secure context (`support.mjs`). The browser decode path was not timed in this run.

Limits: the JPEG reference is ffmpeg `mjpeg -q:v 5`, not Chromium's `q65`. Bytes per frame are similar (about 108–113 KB here against about 92–95 KB for the Chromium capture). VP8 was run with the realtime deadline and `cpu-used 8` only, as documented in the libvpx options; I did not tune it. Its encode cost is far above realtime here, so it is ruled out on this host.

### Recommendation (smallest justified)

1. Ship the event-driven JPEG push with a one-frame slot and app-level frame ack, as CLO-1013 recommended. The click gain is large (visible p50 about 60 ms against about 320 ms for the as-shipped poll) and needs no encoder.
2. Do not add an encoder yet. H.264 would cut sustained motion or scroll bytes by roughly 10–20× at higher fidelity (scroll: 735 kbit/s against about 13.5 Mbit/s for JPEG at 15 fps), with about 9 ms encode and under 1 ms decode per frame here. But those numbers are picture-only, and an encoder adds a dependency. libx264 is GPL, and Chromium's own H.264 path needs its licence checked.
3. If bandwidth on remote links is the limit, use Chromium thinning (`everyNthFrame`, for example 2 to 4) before any send-side cap. It cuts producer CPU and bytes, at the cost of a click-tail quantisation that must be measured end-to-end first.
4. Before any encoder decision, measure the browser-side H.264 decode and paint end-to-end in the viewer (WebCodecs, using the same click-to-visible harness). That is the open item that decides video.
