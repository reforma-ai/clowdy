# Persistent interactive transport

**Tasks:** CLO-746 (parent CLO-745)
**Goal:** Desktop-to-daemon and desktop-to-backend interactive work uses persistent, bounded WebSocket communication, without old-version fallback.

**Settled:** Upgrade together; retain HTTP for bulk/file/attachment transfer, initial authentication and existing non-desktop clients. Existing worker WebSocket remains. Reuse validated HTTP routing and authorization, never introduce privileged generic dispatch. Keep transport errors/unknown mutation outcomes explicit, no arbitrary mutation replay. Compare to CLO-745 baseline. No live app/data, full suite or new PR/worktree.

## Stage 1 — Contract and daemon endpoint
**Depends on:** None
- [x] Complete
- [x] Define versioned request/response/cancel/event envelopes, bounds, correlation IDs, per-target/session lifecycle, lane behavior and protocol errors.
- [x] Daemon authenticated native socket reuses the validated JSON dispatch, scoped to explicit supported routes; HTTP streaming and existing clients stay unchanged.
- [x] Tests for limits, cancellation, lifecycle and existing access controls.
**Verify:** focused protocol and isolated daemon socket tests, lint/types before commit.
**Contract and checks:** `contract.md` (CLO-748; independent review fixed outbound buffer handling, 72 focused daemon and 11 protocol tests passed; pre-existing browser test typecheck errors remain).

## Stage 2 — Desktop daemon transport
**Depends on:** Stage 1
- [x] Complete
- [x] Replace desktop JSON calls and SSE feed with native socket; preserve HTTP bulk and existing terminal/filesystem streams. Use control/interactive and event/background capacity independently, bounded queues and resumable event cursors.
- [x] Reconnect explicitly, reconcile events and mutation outcomes; no legacy fallback. Validate initial history, edit/truncate and cursor gaps. Retain safe full recovery if no durable change journal exists; implement bounded incremental recovery with an authoritative cursor in stage 4.
**Verify:** Independent review fixed subscription-cancel and byte-bound/timeout liveness defects; final targeted 97 tests passed, desktop types/lint clean, isolated real daemon integration repeatedly passed. See `stage2.md`; broader suite 1054 pass/2 pre-existing MIME expectations, network/load acceptance remains.

## Stage 3 — Backend desktop transport
**Depends on:** Stage 1 (may run independently of stage 2 after shared contract)
- [x] Complete
- [x] Main-process credential-owning native socket; backend authenticated client endpoint with current credential and authorization checks. Keep TLS/CA/identity lifecycle, checked IPC and existing worker receipt/ack semantics; never expose bearer to renderer. Retain HTTPS sign-in and non-desktop API.
- [x] Replace desktop interactive backend calls, keep HTTP bulk/auth, explicit failure and no arbitrary mutation replay. No old-version fallback.
**Verify:** independent review fixed foreground teardown on background failure. 110 desktop, 47 daemon, 11 protocol tests passed; protocol types and scoped lint passed. Main changes shipped `95b054f8e`; see `stage3.md`. Integrated platform/network checks remain stage 4.

## Stage 4 — Resumable synchronization and acceptance
**Depends on:** Stages 2, 3
- [ ] Complete
- [x] Implement reliable history change cursor/tombstones or equivalent scoped journal for incremental recovery, gap detection and full recovery only when required; targeted metadata push where supported.
- [ ] Compare one versus separate socket lane implementation under constrained link, event and bulk pressure, measure app-added delay, bounds and correctness. Validate real relay, SSH where feasible, disconnect, multi-target and credential changes; no invented passes.
- [x] Independent integrated review, focused lint/typecheck/build and isolated tests, documented results and push existing PR #82.

**Stage 4 evidence:** History journal `30523338f`, backend yielding `a6fd629c7`; see `stage4-history.md` and `measurements.md`. Integrated 142 daemon + 224 desktop + 11 protocol tests passed, root lint and desktop/protocol types pass, isolated builds pass. Daemon browser-test type errors reproduced on baseline. Real-daemon delta and Electron RootStore/scroll checks pass independently. Remaining acceptance: one-vs-two comparison, real SSH, packet loss, multi-window and packaged Windows. Existing backend metadata polling remains bounded; no backend durable client event feed.

**Research:** `research/index.md`, `research/paths.md`, `research/recovery.md`.
