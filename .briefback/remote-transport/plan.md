# Remote transport responsiveness

**Goal:** Keep chat, send, approval and health responsive on local and remote connections.
**Tasks:** CLO-745
**Decisions:** Existing PR #82 and worktree only; preserve credentials, trust, durable receipt semantics and stream cancellation; no live data, full suite or merge to main. Use measured fixture thresholds, not production guarantees. Keep HTTP/1 unless actual capabilities justify changing it.

## Stage 1 — Baseline and instrumentation
**Depends on:** None. **Tasks:** CLO-745
- [x] Complete
- [x] Map renderer HTTP, SSH, backend relay, worker and history.
- [x] Integrate CLO-744 (`b33944f7a`, 9 focused tests passed; isolated fixture 1403 ms bypass versus 2 ms scheduled).
- [x] Representative fixture with classified timings/load and repeatable percentiles, explicit gaps.
**Read:** `research/index.md`, `research/history-and-baseline.md`.
**Verify:** Two full fixture runs passed at 08f36da31; review fixed cleanup/reporting and passed focused checks and smoke cells. Real SSH and worker relay still unmeasured; see `baseline.md`. No live app.

## Stage 2 — Transport scheduling and connection reuse
**Depends on:** Stage 1. **Tasks:** CLO-745
- [x] Complete
- [x] Per-target bounded foreground/control, metadata, event and bulk scheduling; deadlines and cancellation.
- [x] Backend HTTP reuse scoped to endpoint/account/trust lifecycle; no retries of mutations or redirect changes.
- [x] Protect worker foreground admission from background Git traffic; preserve receipts and ordering.
**Verify:** Renderer 120 tests, worker 43 tests, backend 182 tests plus 79 service/SSH tests after final fix; independent reviews. Commits `0b40190b8`, `9255f738d`. Full fixture candidate passed; see `stage2-results.md`. At 100 ms RTT warm HTTP 208→106 ms, TLS 312→107 ms; real relay/SSH gaps remain.

## Stage 3 — Cache and sync
**Depends on:** Stage 2. **Tasks:** CLO-745
- [x] Complete
- [x] Cache-first history, bounded latest load and incremental cursor reconciliation; stale response/truncate/order correctness.
- [x] Remove redundant metadata polling or coalesce; explicit stale/offline states and scoped caches.
**Verify:** History focused tests and daemon HTTP/rewind 42 passed; independent Electron scroll harness with three 200-row pages preserved anchor to 0 px. Broader desktop review 974 passed, one unrelated BrowserVisuals expectation failed (baseline not checked). Metadata 36 focused tests, failed polling 16→4 per minute; `43ee0c220`. Full recovery after lost feed is intentional; reliable change cursor unavailable. See stage3-history-results.md.

## Stage 4 — Integrated acceptance and shipping
**Depends on:** Stage 3. **Tasks:** CLO-745
- [ ] Complete
- [ ] Matrix from task description, measured baseline/candidate, independent review, relevant lint/typecheck/build and isolated checks; document remaining gaps.
- [x] Commit and push `clowdy/dev` to PR #82, not main.

**Stage 4 evidence:** `512f7f6bc` isolated relay report, `75dbb7d61` final matrix, `7a52f7199` combined background admission, `d24c5da79` backend yielding. See `final-integration.md` and `final-matrix.md`. Implementation and feasible scoped checks are delivered. Acceptance remains in Review: the 1 Mbit/s backend overload cells fail, real SSH forwarding was unsuccessful, packet loss/multiple windows/Windows are unverified, and feed-loss recovery still needs full history. A reliable server change cursor and byte-level backpressure/incremental board APIs would be separate design work; do not treat those as implemented. Root typecheck and unrelated desktop failures reproduced on baseline.

### Stage 2 implementation boundaries

- `apps/desktop/src/main/backends/client.ts`, `service.ts` and their tests: service-owned reusable HTTP/1 pools with bounded active/free sockets and bounded admission queues; isolate by saved connection, authenticated target and trust configuration, with teardown on lifecycle changes. Keep one-shot native sign-in/probe requests separate unless their lifecycle is explicitly owned. Preserve existing URL validation, TLS CA, no redirects, response limit and abort behavior; avoid a global pool that retains tokens indefinitely. Include queue time in deadlines and never automatically replay a mutation.
- `apps/desktop/src/renderer/daemon/requestScheduler.ts`, `httpTransport.ts` and tests: retain CLO-744 foreground bypass and account for finite metadata bodies; classify actual API paths rather than broad assumptions about streams/files. Use bounded waiting and reject/abort stale reads without buffering bulk streams. Confirm behavior against fixture before shipping.
- `apps/daemon/src/backend/worker/worker.ts` and associated tests: preserve the 32-operation total limit and durable request receipts; reserve worker admission for machine/chat control by bounding ephemeral Git traffic. Do not change command sequencing, acknowledgment or retry semantics.
- These slices have separate file ownership, but verify their integration and latency together. `service.ts` credential transitions are serialized with in-flight requests, so pool teardown must preserve the existing sign-out/revocation workflow rather than abort a required revocation.

### Stage 3 synchronization invariant

`RunStream.reload()` currently reconciles missed events with a complete snapshot. Plain `after=lastSeq` cannot replace this after feed loss: edits can reuse sequence numbers, updates to an existing item keep its sequence, and truncation can remove the tail. Introduce bounded history windows and a reconciliation strategy that preserves these cases (full recovery when no trustworthy cursor exists, or a server-issued change cursor with tombstones). A cached history window must never silently omit unresolved approvals/questions or alter edit/fork eligibility. Use existing `listMessagesBefore` as a reference for indexed descending pagination, not as an equivalent of the full stream. The baseline's 2.1 MB large-history cell is the primary bandwidth comparison.
