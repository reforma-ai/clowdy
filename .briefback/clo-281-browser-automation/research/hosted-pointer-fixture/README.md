# CLO-1026 pointer feasibility

Research-only probe completed on sandboxed HeadlessChrome156.0.8078.159. No production/shared/prior fixture edits. CLO-1026 remains In progress for implementation after CLO-1020 releases hosted.ts.

[Exact observations and reproducible command](probe-findings.md), [proposed wire contract and implementation ownership](contract.md), [final asserted results](results.json), [probe](probe.mjs), [inspected screenshot](scene.png).

Native HTML draggable/drop works with raw mouse events, no interception needed on this installed build. Preserve move progression so target receives dragOver before up. Pointer-capture slider, text selection, hover, secondary/double click and horizontal/vertical wheel also passed. Final baseline command exit0. No claim that experimental interception/cancel exploratory block is part of that stable pass.

Cancellation is the main compatibility constraint. cancelDragging alone leaves arbitrary JS pointer handlers active; release clears held state but can emit a click even offscreen/clickCount0. Native drag cancellation acknowledgements were inconsistent. Cleanup cannot wait behind gesture input queue; use bounded original-target/document cleanup and safe retirement fallback. After committed navigation do not send stale mouseup: it reaches replacement DOM even on same session. Cancel/abandon old state, and accept only a new explicit fenced gesture. No generic application rollback or click-free cancel guarantee.

Fresh per-session pointer capability; stream-only bounded mouse phases and wheelXY; legacyclick/scroll unchanged. Reuse session/revision/ack and ordered focus/keyboard queue. Coalesce only moves/wheel while preserving press/release and target-over progression. No files/touch/client drag data. Detailed ownership in contract.md; no implementation in this turn.

Compatibility verified only installed156 in disposable namespace-sandboxed image with private CDP pipe/networknone. No historical worker/browser matrix, real relay delayedlink, physical viewerdisconnect or production UI run. Existing enrolled fixture left unchanged. Own container/profile removed; no live app/devices/Docker1/2/desktop focus/commits.

Context7 and [official CDP Input definitions](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Input.pdl) consulted before new calls. Docs are current tip-of-tree, actual156 behavior established by this probe, not inferred from docs.
