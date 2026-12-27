# Remote browser rework

Task: CLO-1035, a child of CLO-544. The analysis started from `4f29b0bab`. Goal: both remote browser modes answer in about one network round trip, with less code split by responsibility.

## How it works

- **Stream from the device.** The Linux daemon runs headless Chromium per tab over a private debugging pipe. JPEG frames go to the worker, the relay and the viewer, which paints them into an `<img>` outside React. Input and page commands go the other way.
- **Native tab.** An Electron view uses a loopback proxy. The proxy sends its connections over SSH or over one multiplexed Cloud tunnel (`BrowserTunnelMux`) to the device, which opens the TCP connections.

## What was slow

- Each frame and each input waited for its own live access checks at the relay, and one frame in flight limited the rate to one per round trip. Fast typing could end the stream.
- Every frame rendered the whole panel.
- A native tab over Cloud opened a tunnel flow per HTTP request, waited a round trip before a connection could send, and shared one 256 KB window between all connections. Desktop and the worker each had their own copy of the tunnel logic.
- One agent action on a hosted tab made 29 to 49 relay checks, one after another.
- `hosted.ts` held the debugging pipe, launch, tab, agent actions and sessions in 1861 lines.

## Stages

- [x] **CLO-1036: admit a viewer once.** `94c469f8a`. Access is checked when the stream opens and then follows revocation signals.
- [x] **CLO-1037: several frames per round trip.** `ae27d9a1d`. A small window of frames, painting outside React, input that does not wait for frames.
- [x] **CLO-1038: one shared multiplexer for native tabs.** `e7add5cc6`, `294cd7a77`. Desktop and the worker use the same code. Connections send at once, share the link fairly and adapt their window to it.
- [x] **CLO-1039: split the runtime, fewer grant checks.** `8863c4faf`, `e91d6327a`. One check answers for a whole agent action. `hosted.ts` became `cdp-pipe`, `hosted-launch`, `hosted-tab`, `hosted-agent`, `hosted-url` and the session registry.
- [x] **Follow-up.** `03db2de31` keeps a late picture of the old page off a new address. `6fc07d7f7` and `026372b0d` fix the findings of the last review: tiny upload pieces, a pace that fell on a quiet tunnel, NTLM sign-in, and a cancelled drag that was reported as done.

CLO-1039 also proposed merging the target, admission, runtime and authority layers into one binding. That was not done: another chat is still changing `hostedExecution`, `hostedRuntime` and `hostedAdmission` under CLO-936. The repeated checks behind those layers are gone, the layers are not.

| File | Lines before | Lines after |
| --- | --- | --- |
| `apps/daemon/src/backend/worker/browserTunnel.ts` | 1177 | 134 |
| `apps/desktop/src/main/remote/browserCloudProxy.ts` | 817 | 293 |
| `apps/daemon/src/browser/hosted.ts` | 1861 | 486 |

The tunnel logic of the first two moved into `packages/protocol/src/browserTunnelMux.ts`. The CLO-1038 commit is 1976 lines added and 3423 removed.

## Measurements

Real daemon, relay and Chromium in a disposable container, with the delay added on a local link. Not measured over a deployed Cloud.

| Stream | Frames per second | Click to frame | Click during motion | 16 characters |
| --- | --- | --- | --- | --- |
| before, 100 ms RTT | 4.2 | 281 ms | 344 ms | ended the stream |
| after, 100 ms RTT | 29.4 | 128 ms | 124 ms | 445 ms |
| before, 300 ms RTT | 1.6 | 784 ms | 1277 ms | ended the stream |
| after, 300 ms RTT | 26.8 | 333 ms | 464 ms | 1673 ms |

| Native tab, ms | First request | CONNECT | 150 modules | 16 MB | Request during a download |
| --- | --- | --- | --- | --- | --- |
| before, 100 ms RTT | 224 | 216 | 5379 | 7181 | 216 |
| after, 100 ms RTT | 121 | 115 | 2749 | 1234 | 104 |
| before, 300 ms RTT | 631 | 618 | 15448 | 20368 | 617 |
| after, 300 ms RTT | 313 | 306 | 7813 | 3399 | 320 |
| before, 100 ms RTT and 2 MB/s | 226 | 219 | 5914 | 9712 | 501 |
| after, 100 ms RTT and 2 MB/s | 132 | 123 | 3121 | 10192 | 122 |

| Agent on a hosted tab, 100 ms RTT, ms / relay checks | Open | Read | Click | Type | Screenshot | Navigate |
| --- | --- | --- | --- | --- | --- | --- |
| before | 5321 / 49 | 3116 / 29 | 4423 / 42 | 4441 / 42 | 3067 / 29 | 4213 / 40 |
| after | 835 / 1 | 83 / 0 | 341 / 1 | 149 / 0 | 201 / 0 | 159 / 0 |

## Decision: how old a grant check may be

A worker accepts a confirmation for one second, counted from when the check was sent. The relay also sweeps periodically, every 250 ms, and pushes revocations. A pushed revocation ends the grant at once, whatever the window says. The sweep is not a hard limit on how long a revoked grant can live.

## Checks

- Stream suite on real Chromium: 32 pass. Hosted agent and runtime fixtures pass.
- Daemon tunnel, resilience, interactive, workspace and grant suites pass. Panel tests: 307 pass before the follow-up, then the two viewer files again after it.
- `apps/desktop/scripts/check-browser-device.ts` in Electron passes.
- The hosted panel was driven against a real Chromium at 380 px and 900 px, light and dark.
- The full repository suite was not run.

## Known gaps

- A page that is reattached after a dropped connection loses its state.
- One Chromium per tab, at most three sessions, closed after 60 seconds without use.
- `history()` is one debugging call per frame.
- Favicons are PNG only.
- Over Cloud, a CONNECT to a site that cannot be reached gets 200 and then closes, where it used to get 502. This is the price of not waiting a round trip.
- The relay reads the database for each worker message (`verifyWorkerPeer`).
- NTLM through the proxy was checked against a stand-in site, not a real server.
- Desktop, the relay and the worker have to run the same build, since they count tunnel bytes alike. The tunnel is not on `main` yet.

## Reproduce

`bench/` holds the measurements and `panel/` the real panel over a disposable daemon. Both need Docker and a seccomp profile for Chromium in `SECCOMP`.

```sh
B=$PWD/.briefback/remote-browser-rework/bench
sh $B/run.sh $PWD <label> <one-way link delay> [bytes/s] [agent.bench.ts]
sh $B/native.sh $PWD <label> <delay> [bytes/s]
sh $B/test.sh $PWD ./test/hosted-browser-stream.test.ts
```

A delay of 25 gives a round trip of 100 ms, 75 gives 300 ms.
