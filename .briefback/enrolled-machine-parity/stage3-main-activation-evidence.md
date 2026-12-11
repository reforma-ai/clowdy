# Main enrolled selection activation

`CLO-760`, 2026-12-11. Requested base `d27404d4d`; shared checkout advanced concurrently to `0401b3160ead8e6dd93c23b243b104e335b9d9bf` during this assignment. Checks include current concurrent protocol/action/renderer work. Changes here are uncommitted. No backend/protocol/renderer source edits were made by this assignment.

## Typed public contract

Renderer: `await window.desktop.remote.connectEnrolled?.(connectionId, machineId)`. The optional method preserves compatibility with older shells and existing bridge fixtures. Preload invokes `desktop:remote-connect-enrolled` with exactly those two fields. The IPC handler applies the existing top-level trusted sender/frame guard before calling `RemoteService.selectEnrolled`; main rejects malformed identity strings. No IPC tuple, URL, credential, CA or destination is accepted.

`BackendService.selectWorkspace(connectionId, machineId)` resolves the existing local or saved hosted/SSH target, verifies the current authenticated backend/client account against the connection, then reads `/v1/machines/:id` from that backend. The returned machine must have the requested ID and explicit workspace access `owner` or `granted`. Missing legacy authority, scoped access, a mismatched machine/account and unavailable backends are refused. The machine row has no backendId field: its backend binding comes from the authenticated identity and fixed backend target. After the lookup the service checks current selection state again. Backend session creation remains the authoritative grant check against a change after directory lookup.

RemoteService revalidates the canonical tuple when connecting/restoring. Explicit selection now has a request generation before its first asynchronous lookup, so a later local/SSH/enrolled switch prevents a delayed selection from activating. Existing connectEnrolled performs the second tuple check and whole-window switch.

`getDaemon` returns `{ url, token, mode: 'enrolled-http-sse', selection: { connectionId, backendId, userId, machineId } }` for an active enrolled address. URL/token belong to the private main loopback adapter, never the backend member credential. Local and SSH addresses retain their existing shape. `RemoteService.windowAddress()` creates this trusted descriptor. Preload retains validated mode/identity metadata on daemon-change events and strips foreign identity fields. `parseRemoteState` now preserves validated enrolled metadata and rejects simultaneous enrolled/SSH selections. Different selection/mode reloads through existing RemoteService semantics; the adapter keeps the same loopback address across ordinary reconnects.

## Composition and lifecycle

Main index injects the real BackendService directory/open/stop seam into RemoteService after both services exist. Its remote address branches accept enrolled sources, including browser control's existing remote context flag. This does not add a browser/native control route or broaden network destinations.

`BackendService.onWorkspaceInvalidated` is a main-only subscription. Credential mutations, disconnect/quarantine paths, completed browser credential replacement and local backend refresh notify it. Main routes that notification to `remote.enrolledInvalidated`. Ordinary workspace stop/switch has no invalidation notification, preventing recursion. Removal/sign-out invalidate immediately before queued cleanup; local refresh invalidates before publishing replacement credentials. Service disposal still closes the managed connections directly.

Local enrolled restoration uses `prepareLocalWorkspace()`, which joins only local readiness, before calling remote launch. Saved hosted/SSH checks still start in the background and cannot hold up this local readiness path. Normal local/SSH remote launch keeps its prior ordering. Local backend pairing is already asynchronous and remains device-scoped.

Main requires these negotiated core session capabilities: health, snapshot, events, project-snapshot, chat-items, run-items, fs-list, fs-read, fs-write, fs-watch, workspace-command, terminal-list, terminal-create, terminal-close, terminal-stream. `WorkspaceConnectionOptions.requiredOperations` is an optional main-only gate; main passes the core set through BackendService. A session missing any required operation is refused with revoked status rather than activating a guessed fallback. The gate does not add routes; the shared classifier and session's advertised operation set still decide every request. Additional surfaces remain subject to their explicit route/capability policy and are not claimed as complete parity.

## Paths and checks

Changed production paths: main/index.ts, main/ipc.ts, main/remote/service.ts, main/backends/service.ts, main/backends/workspaceConnection.ts, preload/index.ts, shared/bridge.ts, shared/remote.ts and shared/remoteState.ts. Tests extend existing remote/service, remote/ipc, backend workspaceService/workspaceConnection and shared remoteState suites. No new standalone fixture was added.

Observed final checks, all exit 0:

- From `apps/desktop`: `clowdy with-lock tests -- bun run test -- src/main/remote/service.test.ts src/main/remote/ipc.test.ts src/main/backends/workspaceService.test.ts src/main/backends/workspaceConnection.test.ts src/shared/remoteState.test.ts` — 5 files, 145 tests passed, 17.16 seconds
- From `apps/desktop`: `bun run typecheck` — source and scripts passed
- Root scoped `bunx biome check` on all 14 changed production/test TypeScript paths — no fixes
- Root `git diff --check` — clean

Fixtures demonstrate local/hosted canonical access and denial, malformed IDs, IPC sender/frame checks and exact argument forwarding, non-recursive mutation invalidation, preserved/validated metadata, required-capability rejection, local readiness followed by canonical selection/session opening, stale selection after disconnect, and existing local/SSH/enrolled switches/restoration and adapter streaming behavior. Independent read-only review identified delayed selection and dropped preload mode metadata plus unrelated-backend startup delay; all three were corrected before final checks. Reviewer did not run a second check after fixes.

## Remaining verification

No actual Electron restart, packaged application, live SSH/backend, full suite or end-to-end renderer activation was exercised. Main index startup ordering was checked in source and its local readiness/session path through disposable fixtures; the Electron entrypoint itself was not executed. Preload daemon-change preservation was typechecked and reviewed, not exercised inside a real window. Concurrent action/protocol review may change capability names or required operations; recheck that contract before integration. Core gating does not imply every workspace surface or native-device operation is available. Parent independently reviews/integrates; task remains open. No commit or PR.
