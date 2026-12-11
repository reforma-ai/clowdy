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
- [ ] Complete
- [ ] Replace desktop JSON calls and SSE feed with native socket; preserve HTTP bulk and existing terminal/filesystem streams. Use control/interactive and event/background capacity independently, bounded queues and resumable event cursors.
- [ ] Reconnect explicitly, reconcile events and mutation outcomes; no legacy fallback. Validate initial history, edit/truncate and cursor gaps. Retain safe full recovery if no durable change journal exists; implement bounded incremental recovery with an authoritative cursor in stage 4.
**Verify:** focused renderer transport/store tests, isolated fixture, disconnect at send/ack boundaries.

## Stage 3 — Backend desktop transport
**Depends on:** Stage 1 (may run independently of stage 2 after shared contract)
- [ ] Complete
- [ ] Main-process credential-owning native socket; backend authenticated client endpoint with current credential and authorization checks. Keep TLS/CA/identity lifecycle, checked IPC and existing worker receipt/ack semantics; never expose bearer to renderer. Retain HTTPS sign-in and non-desktop API.
- [ ] Replace desktop interactive backend calls, keep HTTP bulk/auth, explicit failure and no arbitrary mutation replay. No old-version fallback.
**Verify:** backend/socket/bridge tests, real isolated paired workers and reconnect/revocation.

## Stage 4 — Resumable synchronization and acceptance
**Depends on:** Stages 2, 3
- [ ] Complete
- [ ] Implement reliable history change cursor/tombstones or equivalent scoped journal for incremental recovery, gap detection and full recovery only when required; targeted metadata push where supported.
- [ ] Compare one versus separate socket lane implementation under constrained link, event and bulk pressure, measure app-added delay, bounds and correctness. Validate real relay, SSH where feasible, disconnect, multi-target and credential changes; no invented passes.
- [ ] Independent integrated review, focused lint/typecheck/build and isolated tests, document results and push existing PR #82.

**Research:** `research/index.md`, `research/paths.md`, `research/recovery.md`.
