# Desktop workspace service composition

`CLO-759`, 2026-12-11. Base: pushed `45763c2a23591af78086cbdc97317f313d08afae`, shared `clowdy/dev` checkout. Changes are uncommitted. Concurrent backend/protocol and parent plan edits are outside this assignment.

## Interface and lifecycle

`BackendService.openWorkspace(selection: WorkspaceSelection): Promise<WorkspaceConnection>` is a main-only method. It accepts the stable saved connection ID, backend ID, account user ID and selected machine ID. Opening replaces the prior workspace for that saved connection; different backend connections are managed independently. It returns the existing adapter and its local address/status contract. No bridge, IPC, environment selection or renderer code invokes it yet.

`BackendService.stopWorkspace(connectionId): Promise<void>` invalidates pending selections synchronously, removes the managed connection, starts adapter stop immediately and waits for that connection's cleanup. It can be called before an open finishes. Cleanup on another backend does not block it. An open that loses its selection generation rejects rather than publishing an adapter. A backend that is temporarily unavailable can return the existing adapter in offline state; callers must observe its status.

The resolver uses BackendService's existing durable store, credential reader, target resolver, pinned CA and SSH tunnel machinery. It checks the immutable backend/account selection before and after asynchronous work, verifies the current backend client identity through the existing identity API, rereads the durable token and destination binding, and returns the resolved main-owned target. It never accepts a renderer-provided destination or credential. The adapter and backend session enforce the selected machine and authoritative grant. A changed backend/account is quarantined through existing blocked-connection machinery. Missing credentials return no target; temporary resolution failures remain offline.

Removal, sign-out and editing an existing saved connection reserve a per-connection mutation barrier at invocation, stop its workspace before queued mutation work, and refuse concurrent opens/resolvers until the mutation ends. Existing disconnect paths and completed browser credential replacement also stop the managed adapter. Service disposal starts stop for all managed workspaces before disposing pooled sockets and tunnels. The existing service `dispose()` remains synchronous; callers that need awaited workspace cleanup use `stopWorkspace` first. No local or SSH connection selection behavior changed.

## Changed paths and checks

Production: `apps/desktop/src/main/backends/service.ts`.
Tests: `apps/desktop/src/main/backends/workspaceService.test.ts`.
Evidence: this file. No adapter, backend, protocol, renderer or parent plan edits were made in this assignment.

The closest suites are `service.test.ts` (saved backend identity/credential behavior) and `workspaceConnection.test.ts` (standalone session listener). A separate fixture suite joins both real classes with disposable store/secret files and an authenticated loopback HTTP backend. Its eight cases cover selected machine read through the local bearer, active-stream cleanup on removal and sign-out, wrong-account selection, durable credential removal despite a populated cache, changed backend account identity, stop during delayed identity resolution, and reopening during sign-out. No network mock or live host is used; fixture encryption is deliberately test-only.

Final checks, all exit 0:

- From `apps/desktop`: `clowdy with-lock tests -- bun run test -- src/main/backends/workspaceService.test.ts src/main/backends/service.test.ts src/main/backends/workspaceConnection.test.ts` — 3 files, 78 tests passed
- From `apps/desktop`: `bun run typecheck` — desktop source and scripts passed
- From root: `bunx biome check apps/desktop/src/main/backends/service.ts apps/desktop/src/main/backends/workspaceService.test.ts` — no fixes
- From root: `git diff --check` — clean

Independent review identified a mutation/open race and cleanup waits spanning unrelated connections. Both were fixed before final checks. The reviewer did not repeat the review after those fixes. No baseline check failures were observed in the scoped commands.

Tested SHA-256:

- `service.ts`: `081e3d1a8a8c72701b9486e90d811ed70d594dfd6991aafb306fa0c9878a8ea4`
- `workspaceService.test.ts`: `01c1ba24ce07026277e3b8849ec38ee4e6a58d5aa5de0dbe9786083ca6344ab0`

## Remaining integration

Stage 3 must compose these methods into RemoteService and window selection only after backend capabilities cover the transport. No IPC exposes this seam, and no incomplete workspace is activated. Actual enrolled-worker acceptance, CA-pinned HTTPS, real SSH endpoint changes, browser sign-in replacement timing, local-backend workspace selection, packaged platforms and independent cleanup timing across two slow backends were not exercised by this new suite. Existing backend/SSH behavior is covered only by the focused existing service tests here. No full suite, app restart, live hosts, commit, PR or task-status change.

## Superseding independent review

The final candidate and source hashes are in `stage2-desktop-composition-review.md`. Credential mutation paths now bound their workspace cleanup wait to three seconds while immediate local closure and epoch invalidation remain in force. Invalid selections are refused before touching state. The independent review verified 80 focused desktop tests, desktop typecheck and scoped lint. This supersedes the earlier check counts and hashes above. The existing exclusive-operation queue may still await earlier requests; real worker and UI integration remain outstanding.
