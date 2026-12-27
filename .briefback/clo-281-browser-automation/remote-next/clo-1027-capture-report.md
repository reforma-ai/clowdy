# CLO-1027 authenticated execution capture

Task CLO-1027 under CLO-1020; working chat `cht_01MAW43M0FBRNPKH7S036CAYS7`, coordinator `cht_01MAPQRE36YRA94FDG9H6NYY5K`. Integration boundary: `1a40baf3e729a5379c2591dd0c4cbbd3d4d75e20`. This is an uncommitted capture slice. Production hosted runtime selection remains disabled. Both tasks remain In progress.

## Boundary and behavior

The existing authenticated worker command path retains the actual relay owner user ID and backend/machine enrollment. A server-private WeakMap registers the proof on the exact ActorContext created by the worker boundary. Copying its fields cannot confer authority. Direct HTTP, background and internal callers cannot infer a worker principal from project links or machine-owner-visible Store rows.

WorkerStore now persists an opaque non-secret membership generation in a separate internal table. Identical membership saves and daemon restarts preserve it. Real token, URL, CA or machine changes and removal/re-pair rotate it, including replacement with the same machine ID and unchanged createdAt. Generation updates and membership changes commit atomically. The authenticated tunnel also rejects commands from its old membership snapshot after replacement. Credentials remain confined to the existing worker enrollment storage and private transport checks; they are not added to run records, payloads, bindings or logs.

HostedExecutions captures committed first-start and explicit resumed turns through the existing sendMessage branches, before actual serialized driver launch/delivery. Each capture creates a fresh execution identity despite reuse of Run.id. Rollback drops installation and launch callbacks. Queueing leaves the active turn untouched. An unstaged background launch invalidates eligibility rather than inheriting a previous source. The execution owns its own lifetime, independent of the originating HTTP request or any viewer connection.

Live checks match principal, backend, machine, enrollment, exact captured project/Space link, chat/run, registered folder/worktree and resolved path. Terminal and place changes recheck through the Store subscription; membership and link changes trigger worker proof subscriptions. Exact Space relinking refuses even when the owner can access both Spaces. Read/use/publication callers must call the live validator; same-process subscriptions abort already held lifetimes promptly.

## Exact owned source

- `apps/daemon/src/actor.ts`: private authenticated worker proof registry and enrollment field
- `apps/daemon/src/backend/worker/store.ts`: persisted generation and membership invalidation notifications
- `apps/daemon/src/backend/worker/tunnel.ts`: actual owner principal, private proof and enrollment/exact-link checks
- `apps/daemon/src/browser/hostedExecution.ts`: in-memory per-execution capture and lifecycle
- `apps/daemon/src/commands/context.ts`, `src/daemon.ts`: daemon-scoped capture service composition
- `apps/daemon/src/runs/messages.ts`, `src/runs/driver.ts`: first/resume staging and serialized launch ticket consumption
- `apps/daemon/src/backend/worker/enrollment.test.ts`, `apps/daemon/test/hosted-execution-worker.test.ts`: disposable enrollment and authenticated relay proofs

No hosted.ts, hosted stream handler, viewer, benchmark, native attachment or shared relay edits belong to this slice. Other working-tree modifications belong to their respective owners.

## Verification

The real worker fixture starts disposable backend/daemon services and sends authenticated commands through the actual relay and worker dispatch. It does not fabricate an owner ActorContext. It passed 7 tests with 46 assertions: first/resume fresh identity, queue preservation, capture-before-launch, rollback without installation or launch, same-ID enrollment replacement, direct/forged/background refusal, exact Space relinking, non-owner denial and HTTP-independent lifetime. Command: `bun test test/hosted-execution-worker.test.ts --timeout 20000`.

The exact uncommitted source hashes are in [clo-1027-capture-source.sha256](clo-1027-capture-source.sha256). Additional focused checks at this source revision:

- `bun test src/backend/worker/enrollment.test.ts test/backend-daemon-tunnel.test.ts --timeout 20000`: 19 passed, 153 assertions
- `bun test src/browser/broker.test.ts test/browser-repl.test.ts --timeout 20000`: 144 passed, 438 assertions, including existing native routes
- `bun test src/browser/hostedAdmission.test.ts --timeout 20000`: 21 passed, 55 assertions
- daemon `bun run typecheck`: passed
- scoped `bunx biome check` on the ten listed source/test files: passed
- independent source review: passed after fixing exact Space relinking; reviewer did not rerun tests

No full suite, running app, live device, window focus, Docker, commit, push or PR was used.

## Remaining integration and limits

This service is intentionally not connected to a default BrowserAdmission provider. The next runtime adapter must consume `HostedExecutions.read(owner)` / `currentExecution(owner)`, retain the returned execution identity and independent lifetime, and call `assertCurrent(binding, signal)` before and after awaited selection, navigation, broker actions and publication. It must also retain existing run-grant, origin, document, lease and generation checks. A failed or lost hosted choice cannot fall back to native.

The real hosted adapter still needs server-created target/open navigation after existing origin approval, subsequent navigation on the held tab, and authenticated exact selected-session resolution for attachSelected. A UI session reference remains only a selector. CLO-1028 supplies the selection/display contract; the viewer remains CLO-1029-owned. No new target-selection UX is introduced here.

Automatic queued delivery, recovery/restart, provider handoff, internal/thread/background starts and direct hybrid starts have no proven worker admission source and remain ineligible. Hybrid hosted start must be negotiated onto the authenticated worker route or supply separately proven equivalent authority. Capture is process-local and intentionally disappears on restart. Cross-process WorkerStore changes are detected by fresh persisted-generation checks on use; prompt subscription notification is scoped to the daemon's shared WorkerStore instance. Real Chromium create/navigation and selected-viewer end-to-end proof remain for the runtime stage, not this capture fixture.

The coordinator verified all ten source hashes on an isolated candidate based on `0a7388826`. The combined authenticated worker, enrollment, daemon tunnel, broker, REPL and admission suites passed 191 tests with 692 assertions. Daemon typecheck and scoped Biome passed. Production hosted admission remains disabled in this slice.
