# CLO-1030 delayed enrolled relay proof

Disposable snapshot `/tmp/clo1030-pipeline-snapshot` is an APFS clone of the pinned CLO-1025 `1a40baf3e` snapshot, overlaid with the six pipeline production paths in [archived measured-source.sha256](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/pipeline-relay/measured-source.sha256). The working checkout and CLO-1025 snapshots/fixtures were not used as running environments or modified by this proof. Shared CLO-1025 ports were untouched. Own ports: Vite 5689, delay link 5691, enrolled bridge 5791, evidence 5792. Real sandboxed headless Chromium 156, actual HostedBrowserPage + HttpTransport + enrolled worker relay, hidden Electron screenshot runner; no user app activation or desktop focus.

The snapshot reuses CLO-1025's corrected uniquely tagged accounting probe, with 150 ms per TCP chunk in each direction. Ten sequential clicks and five burst clicks at 60 ms spacing; fixed 5000 ms settle tail. One candidate run, not a repeated matrix. An initial exploratory run was superseded after the retry-reset correction; only `final-stream-d150-r1` is the reported click result.

## Click comparison

| Observation | Existing baseline c-pointer-stream-d150-r1 | Candidate final-stream-d150-r1 |
| --- | --- | --- |
| Sequential click-to-presented state p50 | 685.5 ms | 391.4 ms |
| Candidate sequential p90 | Not remeasured | 392.8 ms |
| Trusted page clicks | 15, ordered | 15, ordered, unique expected coordinates |
| Control phases/results | 30 / 30 acknowledged | 30 / 30 ok, ordered IDs |
| Last burst down send after its dispatch | 2289 ms | 377.8 ms |

Sequential p50 improves about 43%; last burst down send delay improves about 83%. The candidate presents 14 distinct frames for 15 state changes, consistent with intermediate burst pixels being coalesced. Every click is proven by trusted device events and matching successful control results; frame count alone is not input accounting. Down/up for an ordinary click are sent together rather than separated by one network round trip.

## Native HTML drag comparison on the same candidate/link

An isolated `/drag` document adds a native draggable card, real drop target and a red-to-blue drop indicator. The probe sends down at (60,180), six moves at 80 ms spacing through x90/150/220/290/330/360, then up at (360,180). Two modes differ only by retaining versus masking the successful-open inputWindow marker, keeping the same production server and link.

| Observation | Marker-masked serial | Window enabled |
| --- | --- | --- |
| Dispatch down to presented drop | 1342.5 ms | 931.2 ms |
| Sent controls / successful results | 4 / 4 | 8 / 8 |
| Trusted device progression | down, dragstart, dragenter, dragover, drop | down, dragstart, dragenter, dragover, drop |

Both drop successfully without drag interception. The serial path coalesces more pending movements while waiting; the window preserves all six sampled movement controls in this run. Native dragover is observed before drop, all evidence events are trusted, and all sent control IDs have successful replies. Drop-to-visible comparison improves about 31% for this single bounded gesture, not a general latency guarantee.

## Commands from the archived checkout and evidence

Run from own snapshot:

```
CLOWDY_VITE_CACHE_DIR=/tmp/clo1030-vite-cache bun .briefback/clo-281-browser-automation/remote-next/performance-relay/vite.mjs
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/measure.mjs --mode=stream --delay=150 --rep=1 --tag=final- --results=results-clo1030.jsonl --clicks=10 --burst=5 --settle=5000 --input=pointer
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/measure.mjs --mode=stream --delay=150 --rep=1 --tag=drag-window- --results=results-clo1030.jsonl --clicks=0 --burst=0 --input=pointer --drag=1
bun .briefback/clo-281-browser-automation/remote-next/performance-relay/measure.mjs --mode=stream --delay=150 --rep=1 --tag=drag-serial- --results=results-clo1030.jsonl --clicks=0 --burst=0 --input=pointer --drag=1 --serial=1
```

All three measure commands exit 0 and their hidden clients exit 0. [archived pipeline-relay](https://github.com/reforma-ai/clowdy/tree/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/pipeline-relay) retains copied probe/evidence/link JSON, PNGs and modified snapshot harness sources. These sources overlay the original performance-relay directory within an isolated snapshot; shared fixture files remain unchanged. `probe-drag.mjs` is new. The fixture's stream wrapper forwards the optional third control argument and logs input epochs. Screenshots for successful clicks and the native dropped state were inspected: existing toolbar and page are visible, no new product controls or panels.

Measured hashes cover the six overlaid production paths. `final-source.sha256` records the later working candidate; the only subsequent viewer change is clearing resizing state after explicit error retry, outside these successful-flow measurements. Other snapshot code remains the pinned baseline. The proof does not claim a historical worker matrix, refusal races in real Chromium, arbitrary latency/bandwidth, OS-level pointer capture, or a full repository gate. Focused refusal/cancellation/scope tests and independent review belong to the coordinating agent.

All own named containers exited and the delay children shut down; own Vite stopped (intentional SIGINT exit 130). Generated connection credential removed. Docker 1/2, live devices and user windows were untouched. No commits or PRs.
