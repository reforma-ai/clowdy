# Routed viewed-mark renderer writes

Implemented after `a36512ef1`, 2026-12-11. Changes remain uncommitted. Concurrent backend/protocol implementation and other artifacts were preserved.

## Behavior

WorkspaceConnection publishes a fresh copy of its negotiated, known operation names. The main routed-workspace result carries these names, and useRoutedWorkspace passes them and the binding's native chat ID into ChatWorkspaceTarget. No session credentials are added to capability publication. Missing capabilities on an old bridge remain unsupported. Capability/native-chat changes participate in workspace scope identity without changing the draft lifecycle.

The routed Changes model enables viewed writes only when both `chat-git-viewed-set` and `chat-git-viewed-clear`, the native binding chat ID, and the typed viewed-write adapter are present. `readonlyTarget` stays true. Diff quoting, native path menus, branch switching, commit/discard, network Git and PR/account actions remain unavailable.

HttpTransport sends POST or DELETE JSON to `/v1/spaces/:space/chats/:backendChat/git/viewed`. Each body contains a copied `expectedPlace` from the canonical project/native chat/folder/workspace binding, with explicit null workspace for the root checkout, plus scope/path and revision for set. Caller local project/place parameters cannot select the request target. There is no generic proxy, native fallback or automatic mutation retry.

The existing ViewedMarks model supplies optimistic marks, serialization, refusal errors, rollback and unloaded-scope refresh. Dispatch and response guards check workspace availability, including queued writes entering the adapter after disposal. Retired scope models and caches remain separate from the new selection. Server-side admission and remap/revoke enforcement belong to the backend implementation.

## Verification

- Desktop `bun run --cwd apps/desktop typecheck`: exit 0
- Biome on all 13 changed desktop TypeScript files: exit 0
- Focused locked Vitest run: exit 0, 96 tests across six files: workspaceConnection, useRoutedWorkspace, workspaceTarget, RoutedChangesView, viewedMarks and httpTransport
- Extended existing transport suite: exact POST/DELETE bodies, native versus backend chat IDs, explicit null workspace, binding copy isolation, 409 propagation and one request per action with no replay
- Extended connection suite: publication filters unknown operations and modifying the returned snapshot cannot grant operations
- Extended renderer suite: absent/empty/partial capability lists do not create a write adapter; both capabilities create it with canonical binding preconditions, without requiring local project/account context
- Independent source review passed: no safety defect found in capability publication, binding preconditions, availability guards or retained read-only restrictions

No full suite, live host, app restart or Electron interaction was run. Existing viewedMarks tests cover queued writes, refresh and rollback; a complete rendered remote A → B → local transition with a mutation in flight was not exercised in this slice. Backend/protocol concurrent changes were outside this renderer review and are not claimed verified here.
