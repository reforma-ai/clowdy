# Native dispatch context proof

Implemented after `69e41ca30`, uncommitted. No operation or authority expansion.

## Delivered

The existing `chat-git-status` alias now invokes the native daemon's existing Git status route and handler in process. `startServer` registers an internal dispatcher over the same native route instances it serves on HTTP. `Route.handle` accepts an optional internal `ChatWorkspaceContext`; the existing Git status handler uses its canonical native Place instead of resolving caller IDs. Ordinary native HTTP calls supply no context and retain their previous path.

`http/workspaceDispatch.ts` is the centralized internal policy/dispatch seam. Its only enabled class is `git-status: read`. Before selecting the native handler it classifies the target using the existing finite route policy, requires an exact canonical project/folder/workspace match, and checks the pinned context. It buffers the finite response and checks again before release. Native actionable and internal errors retain native response shape/status. The worker read alias still checks membership and pins its binding, and backend full-session/readable-chat checks still guard dispatch/response. No HTTP endpoint, header or serialized caller value can supply this internal context.

No protocol or negotiation change was needed: existing peers still use the same supported operation, and old aliases remain. Other reads still use their existing loopback path pending deliberate migration. Mutations remain on existing service entry points with admission inside their native queues; they are not admitted by this read dispatcher. Network/provider/task/chat authority stays backend actor-aware. Native linked-project guards and arbitrary destination restrictions are unchanged.

## Verification

One focused behavior command: `bun test ./test/backend-chats.test.ts --timeout 20000 -t 'full machine sessions resolve'` from `apps/daemon`: 1 passed, 101 assertions, exit 0. Its native/routed status parity and different-worktree checks now run through the new internal dispatcher. Existing fixture also exercises grant/private/mapping/revocation behavior and mutation regressions. No additional suites were run.

Five-file scoped Biome and diff whitespace checks passed. Daemon typecheck exits 1 on existing errors outside changed paths in browser-electron tests and imported desktop transport/filesystem types; no changed-path diagnostics. Combined critical source authorization review passed: no authorization, destination or body bypass found; no route/header override introduced. Unexpected internal-error mapping was adjusted to native 500 semantics after the reviewer read that catch block; no authority logic changed.

## Practical continuation

Move additional already-supported native read handlers onto the same canonical context and centralized policy classes, keeping aliases as compatibility shims. Consolidate place binding in the native dispatch layer rather than writing parallel feature schemas. A later version-negotiated native-context transport can carry the existing native API shapes to this dispatch seam; the route table remains finite and unknown targets fail closed.

Do not admit mutation handlers merely by adding their names to a read list. Native mutation handlers need the context's admission callback at the existing queued/validated side-effect boundary, with linked-project guards still effective on ordinary machine/native calls. Backend actor-aware actions stay a distinct central policy class, never native credential fallback. This proof deliberately opens no new mutation or generic forwarding surface.

No renderer edits, full suite, Electron, live host, restart, staging, commit or PR.

Tested base `67ecb30d77e63d7ef0b084fc3dfc82995cb249c2` plus uncommitted changed-file SHA-256:

```text
06a51568483aa092264b1ae6b016630c4c3e644260cf28d01ca133f4c2c2ea60  apps/daemon/src/http/workspaceDispatch.ts
51c076b399d959c4ce6cddafac9938038998b5cc065c315e1bba31d71a170f75  apps/daemon/src/http/routes.ts
f1bc8e176ae8bb5670ec995be3a5c4025499fab5be39bd787aaea3992cbb022b  apps/daemon/src/http/server.ts
0c227225fdfe9b22b51a6f598ed8dcf36245687615690b3dea24127a653ae625  apps/daemon/src/backend/worker/gitReads.ts
9923e3561944614b9a1c59e74dc8e29456d8983f036b6753d1ee436848ba6451  apps/daemon/src/daemon.ts
```
