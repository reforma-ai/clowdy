# Enrolled whole-window main lifecycle

`CLO-760`, 2026-12-11. Base `59decc72d2cddcfc302635bc44f75336b3e6cdcb`, shared `clowdy/dev` checkout with concurrent backend, terminal and renderer transport work. This assignment changes only main remote service/store/source, their existing service tests, shared remote types, and this evidence file. No commit or PR.

## Main composition seam

`RemoteServiceDeps.enrolled` is optional and main-only:

- `resolve(selection)` must read the saved backend/account and canonical machine directory, enforce current machine access, and return the same validated `{ connectionId, backendId, userId, machineId }` tuple, or undefined. No URL or token is accepted by this method. The service validates tuple syntax, copies only those four fields and compares every identity against the canonical result
- `open(selection, status)` composes `BackendService.openWorkspace(selection, status)` and returns its address-bearing connection
- `stop(connectionId)` composes `BackendService.stopWorkspace(connectionId)`; stop must invalidate pending opens immediately, as the existing backend seam does

`RemoteService.connectEnrolled(selection)` switches whole-window mode. It is not part of RemoteActions or RemoteBridge, so no current IPC handler exposes it. `state().enrolled` is distinct typed metadata; `activeId` remains the SSH environment identifier only and is null for enrolled mode. SSH install, update and host trust cannot target an enrolled tuple. `address()` and `source()` select the enrolled connection only while its metadata is active; a missing address gives `none`, never `local`. Source `enrolled` identifies the trusted transport mode for future main/renderer configuration.

`RemoteService.enrolledInvalidated(connectionId)` is an explicit main notification seam. Main must invoke it when BackendService removal, sign-out, local refresh or replacement invalidates a workspace without an adapter status callback. BackendService deliberately suppresses stopped-generation callbacks, so wiring only open/status/stop is insufficient for those mutations. Invalidation stops the connection, reports failed access and retains enrolled metadata without falling back. This notification is not wired yet because main index/IPC activation is outside this assignment.

Switches immediately stop the prior SSH/enrolled connection. Serialized activation validates the canonical tuple, persists only identity metadata and opens the main adapter. Generation checks and cancellable waits prevent delayed directory/open results or callbacks from changing a newer selection. Directory failure after stopping an old environment settles failed state and reloads windows when their source changes. Offline maps to reconnecting; revoked or externally stopped access maps to failed/auth. Connected uses the app protocol and an empty server-version field because the workspace adapter does not expose a verified native server version.

The environment store persists enrolled metadata separately from SSH rows, using its existing protected atomic file. Selecting SSH or local clears enrolled metadata. On restart, valid enrolled metadata is revalidated and reconnected; rejected access stays selected with source none. Launch honors its timeout and returns status rather than throwing on lookup failure. Window reload comparison now includes the selection identity, including when two selected environments both have no address.

## Required integration

Main index must inject the canonical directory lookup and backend open/stop methods, and route backend invalidation notifications through `enrolledInvalidated`. Its two current `source === 'tunnel'` branches must also accept enrolled sources before activation, return the local adapter address and mark its transport mode as enrolled. The renderer/config thread owns consuming that trusted mode. A future dedicated IPC operation must accept only connection/machine identity and build/validate the canonical tuple in main; it must not accept destinations or secrets. Preload and RemoteBridge have no enrolled connect action today.

No UI, main index, preload, renderer daemon transport or backend adapter was changed. Accordingly this feature remains unactivated and the task remains open.

## Verification and limits

Extended existing RemoteService fixture tests, reusing the SSH fixture and adding a typed backend-seam fixture. Cases cover local → enrolled → local with reloads and persisted metadata without secrets, enrolled → SSH → enrolled, canonical identity mismatch, access loss/offline state without fallback, stale open after disconnect, cancellation of a hung directory lookup, failed persisted-selection restoration, and explicit backend invalidation. Existing remote service/store/source suites cover SSH and local behavior. The fixture supplies the trusted seam, not a real BackendService/backend-worker round trip; that integration still needs acceptance testing.

Independent review found lookup cancellation/failure-state/launch-timeout gaps and the missing invalidation notification seam. These were addressed before final checks. Review did not repeat after fixes. A test invocation was initially refused by another desktop thread's shared test lock; it was rerun after the lock was available. No scoped baseline errors were observed.

Checks:

- From `apps/desktop`: `clowdy with-lock tests -- bun run test -- src/main/remote/service.test.ts src/main/remote/source.test.ts src/main/remote/store.test.ts` — exit 0, 3 files, 151 tests passed
- From `apps/desktop`: `bun run typecheck` — exit 0, including scripts
- From root: scoped `bunx biome check` on `main/remote/service.ts`, `service.test.ts`, `source.ts`, `store.ts`, and `shared/remote.ts` — exit 0, no fixes
- From root: `git diff --check` — exit 0

No live hosts, actual application restart, full suite, packaged-platform checks or task-status changes. Startup timeout boundary and disk-write failure during a switch were not newly exercised. Canonical directory authorization, external invalidation delivery and trusted renderer mode need main integration tests before exposing the connect action.

## Superseding independent review

The independent reviewer fixed six lifecycle defects, including validation before teardown, persistence failure preserving the working environment, correct stop identity, shutdown, persisted-selection rejection and invalidation reload. Final focused remote suite: 341 tests passed; desktop typecheck and scoped lint passed. The new test cases and remaining launch/actual activation gaps are recorded in `stage3-main-selection-review.md`.
