# Grouped native Git dispatch migration

Implemented after `c9e2219ea`, uncommitted. No renderer changes, protocol expansion or new Git feature.

## Consolidation

`http/workspaceDispatch.ts` now maps the already-supported Git aliases centrally to existing native routes under explicit read or queued-mutation classes. It reclassifies the original alias, reparses strict legacy JSON, verifies expectedPlace against the independently resolved context, injects only canonical native folder/workspace IDs and constructs a native request for a fixed finite handler. There is no URL/host/port/method supplied as authority and no generic fetch fallback.

Migrated together: head/status/changes/branches/file/viewed reads; viewed set/clear; selected commit/discard; local branch create/delete preview/delete; clean local switch. DELETE viewed aliases map their existing strict JSON to the native bounded query shape. Branch preview/delete map to the native action discriminant. Expected HEAD/target constraints remain internal native request context, not extra unchecked native fields.

The thin `backend/worker/gitDispatch.ts` keeps old wire aliases, resolves the canonical chat context and delegates. `gitReads.ts`, `gitActions.ts` and `gitViewed.ts` are removed: they no longer carry parallel native service/transaction implementations. `daemon.ts` uses a single Git dispatch path.

Native `routes.ts` handlers now accept the internal wrapper: canonical project/place, optional queued admission and strict legacy-derived branch constraints. Six native reads consume that place. Viewed operations reuse native key validation/storage and invoke admission after asynchronous validation before their synchronous transaction. Commit/discard/branch/switch pass admission into the existing native service queues. Branch preview has read authority only. Native linked-project refusal remains effective for ordinary native/machine requests; only explicit internal context with matching project and required admission can use the supported routed write path. Synthetic in-process requests do not call Bun socket timeout APIs.

Native errors/results are reused. Cancellation is rethrown to the workspace channel rather than turned into a logged internal failure. The focused run initially emitted abort logs during normal queued cancellation; the catch now preserves AbortError, with no authorization/side-effect change. Existing actor-aware network actions, native PR/provider routes, stash/worktree actions and unsupported routes stay outside this policy. Clean switch still uses only the existing local/clean native boundary, with its pinned push identity unchanged.

No protocol or negotiation list changed. Old peers use the same capabilities/aliases; they gain no new operation. This is a grouped migration of existing behavior, not the final native transport negotiation.

## Focused checks

One integrated fixture command from `apps/daemon`:

`bun test ./test/backend-chats.test.ts --timeout 20000 -t 'full machine sessions resolve|routed clean local switch'`

Result: 2 passed, 117 assertions, exit 0. Covers all migrated reads and mutations, native result parity, sibling-worktree isolation, owner/granted/scoped/private and stale identity denial, native linked-route refusal, selected-write behavior, local branch constraints, clean-switch guards, pinned team push rejection and queued grant revocation. No broad or per-route suites were run.

Four-file scoped Biome and diff whitespace checks passed. Daemon typecheck exits 1 with existing outside-path diagnostics in browser-electron tests and imported desktop transport/filesystem types; no changed-path errors. The single combined source authorization review passed: no concrete authority, destination or admission regression found across dispatcher, native handlers, worker adapter and daemon wiring.

No full suite, Electron, live host, restart, staging, commit or PR. Managed server wrappers are unchanged and can migrate separately using the same native request-context classes; network actions must retain their actor-aware class.

Tested base `92f921129bb36721248cb1633a8dda5d7b2fd4f1` plus uncommitted file SHA-256:

```text
026d65cfe83c8c005710adff56dbe4b3927c5ba7d35c6dbfa57016936905f98b  apps/daemon/src/http/workspaceDispatch.ts
7747e43767810a0b3d32c4178711b87248aaa014935b69fd3bb7ffc1e0836a98  apps/daemon/src/http/routes.ts
11715c1cb41449b9177eaf523b1698bdcd0b6a87556d4e995e8df4d5b5c2b3bd  apps/daemon/src/backend/worker/gitDispatch.ts
6de94d67c652ff2b33ebb7e67476d5b675481b13fc3bec37c9a5ac303c4f5cdc  apps/daemon/src/daemon.ts
deleted: apps/daemon/src/backend/worker/gitReads.ts
deleted: apps/daemon/src/backend/worker/gitActions.ts
deleted: apps/daemon/src/backend/worker/gitViewed.ts
```
