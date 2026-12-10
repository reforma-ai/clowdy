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
- [ ] Complete
- [ ] Per-target bounded foreground/control, metadata, event and bulk scheduling; deadlines and cancellation.
- [ ] Backend HTTP reuse scoped to endpoint/account/trust lifecycle; no retries of mutations or redirect changes.
- [ ] Protect worker foreground admission from background Git traffic; preserve receipts and ordering.
**Verify:** Focused transport, cancellation, lifecycle and relay tests; baseline comparison.

## Stage 3 — Cache and sync
**Depends on:** Stage 2. **Tasks:** CLO-745
- [ ] Complete
- [ ] Cache-first history, bounded latest load and incremental cursor reconciliation; stale response/truncate/order correctness.
- [ ] Remove redundant metadata polling or coalesce; explicit stale/offline states and scoped caches.
**Verify:** focused store, API and event/reconnect tests and fixture comparison.

## Stage 4 — Integrated acceptance and shipping
**Depends on:** Stage 3. **Tasks:** CLO-745
- [ ] Complete
- [ ] Matrix from task description, measured baseline/candidate, independent review, relevant lint/typecheck/build and isolated checks; document remaining gaps.
- [ ] Commit and push `clowdy/dev` to PR #82, not main.

### Stage 2 implementation boundaries

- `apps/desktop/src/main/backends/client.ts`, `service.ts` and their tests: service-owned reusable HTTP/1 pools with bounded active/free sockets and bounded admission queues; isolate by saved connection, authenticated target and trust configuration, with teardown on lifecycle changes. Keep one-shot native sign-in/probe requests separate unless their lifecycle is explicitly owned. Preserve existing URL validation, TLS CA, no redirects, response limit and abort behavior; avoid a global pool that retains tokens indefinitely. Include queue time in deadlines and never automatically replay a mutation.
- `apps/desktop/src/renderer/daemon/requestScheduler.ts`, `httpTransport.ts` and tests: retain CLO-744 foreground bypass and account for finite metadata bodies; classify actual API paths rather than broad assumptions about streams/files. Use bounded waiting and reject/abort stale reads without buffering bulk streams. Confirm behavior against fixture before shipping.
- `apps/daemon/src/backend/worker/worker.ts` and associated tests: preserve the 32-operation total limit and durable request receipts; reserve worker admission for machine/chat control by bounding ephemeral Git traffic. Do not change command sequencing, acknowledgment or retry semantics.
- These slices have separate file ownership, but verify their integration and latency together. `service.ts` credential transitions are serialized with in-flight requests, so pool teardown must preserve the existing sign-out/revocation workflow rather than abort a required revocation.
