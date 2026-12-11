# Stage 3 main/IPC activation review

`CLO-760`, 2026-12-11. Independent review of HEAD `0401b3160` plus the uncommitted main/IPC/preload/shared paths in `stage3-main-activation-evidence.md`. Uncommitted; no commit or PR. Concurrent renderer, daemon and protocol work was present in the tree and not touched.

## Confirmed and fixed

1. **A refused explicit selection muted the working connection** (`main/remote/service.ts`, `selectEnrolled`). It bumped the shared `#disconnectGeneration` before its directory lookup. If the lookup was refused or failed, the still-running enrolled connection's `current()` guard went false for good, so offline/revoked status updates were dropped. It now uses its own `#enrolledRequest` token and only compares the generation.
2. **A pending enrolled selection could still activate after an SSH switch.** `connect()` from a non-enrolled state bumped neither counter. `connect()` now bumps `#enrolledRequest`, so a delayed lookup returns silently.
3. **Launch could hang or crash on the local-enrolled restore path** (`main/index.ts`). `prepareLocalWorkspace()` was unbounded and could reject synchronously after dispose. It is now wrapped (never rejects) and raced against `REMOTE_LAUNCH_TIMEOUT_MS`. A stuck local backend then fails closed in the restore lookup, never falling back to local.

Tests added to `main/remote/service.test.ts`: a refused selection keeps the working status live; an SSH switch drops a delayed selection.

## Checked, no defect

- IPC: existing trusted sender/frame guard runs first; exactly two string IDs, validated in both `RemoteService.selectEnrolled` and `BackendService.selectWorkspace` (`^[A-Za-z0-9_-]{1,200}$`). No URL, token or CA input.
- Canonical selection: the saved connection target, backend/account identity (`client` principal, matching userId and backendId) and `GET /v1/machines/:id` with `owner`/`granted` access. Hosted entries use the persisted backendId, so a background check does not race restoration. Local restoration waits on local readiness only. Startup restore re-resolves and compares the full tuple.
- Credentials: the backend member credential stays in main. The window gets only the loopback adapter URL/token plus the identity tuple. Preload validates mode and tuple and rebuilds the selection object, dropping foreign fields. `parseRemoteState` rejects enrolled together with an active SSH id.
- No local fallback: an enrolled source without an address is `none`, and `getDaemon` returns undefined.
- Capability gate: all 15 required operations exist in `BACKEND_WORKSPACE_LIVE_OPERATIONS`. A session missing any is refused as revoked.
- Invalidation: credential mutation, disconnect, quarantine and local refresh notify main, which stops the adapter and reloads windows. Ordinary stop/switch does not notify, so there is no recursion.
- Same-machine address and window reload go through the existing `windowsMustReload` selection key.

## Remaining gaps

- No real Electron run, packaged app, live host or full suite. The `main/index.ts` startup ordering and the preload daemon-change handling were checked in source and typecheck only.
- A pending explicit lookup is not cancelled by `enrolledInvalidated` for another connection. It is safe because `connectEnrolled` re-resolves canonical access before activating.
- The required-operation list is duplicated in `main/index.ts`. Recheck it if the daemon action reviewer changes capability names.

## Checks (all exit 0)

- `bunx vitest run src/main/remote src/main/backends/workspaceService.test.ts src/main/backends/workspaceConnection.test.ts src/shared/remoteState.test.ts` from `apps/desktop`: 18 files, 411 tests.
- `bun run typecheck` in `apps/desktop`: passed.
- `bunx biome check` on `main/index.ts`, `remote/service.ts` and `remote/service.test.ts`: clean.

Changed by this review: `apps/desktop/src/main/remote/service.ts`, `service.test.ts`, `apps/desktop/src/main/index.ts`, and this file.

## Parent integration checks

On dcc99c52d with reviewed main and renderer activation paths together (and concurrent Stage 4 work not included), ran the combined main/remote, workspace service/connection/terminal, shared remote-state, renderer remote, MachinesPage, config, Unreachable and MachinePicker suites: exit 0, 34 files, 639 tests. The first typecheck caught a missing name in the new test fixture only; corrected it and reran the affected two-test EnrolledSelection file (exit 0), complete desktop typecheck (exit 0) and scoped Biome (exit 0). Real Electron startup and activation remain separate acceptance.
