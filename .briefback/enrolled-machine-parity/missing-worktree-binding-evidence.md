# Independently reportable missing-worktree binding status

New negotiated `chat-binding-status`: GET `/v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/binding/status`. Existing full-workspace owner/grant, readable-chat and canonical-machine authorization is unchanged on both peers.

`BackendChatBindingStatus` retains existing states and adds:

- `missing-worktree` with the same canonical `projectId`, local `chatId`, folder `{id,path}` and native workspace descriptor as ready. Returned only after current membership/token, exact chat/Space/project/folder mapping and ready workspace association are verified, and stat of that workspace reports ENOENT/ENOTDIR
- `unavailable` without local IDs/paths for permissions and other I/O failures, or an unexpected nondirectory at the workspace path

Missing/stale mappings still return metadata-free `missing`. Pending/unprepared remains pending/not_ready. Desktop main/renderer can label a first-open broken chat using the missing-worktree descriptor while refusing file/terminal access; unavailable must not be guessed as deletion. The exact contract was published on the board.

Old `chat-binding` and its result type are unchanged: the compatibility resolver maps richer missing-worktree/unavailable outcomes back to missing. Old workers do not negotiate the new read. Existing native operation contexts still require a ready binding. No operation repairs, archives, deletes or finalizes anything based on filesystem disappearance.

## Focused check

`bun test ./test/backend-chats.test.ts --timeout 20000 -t 'binding status distinguishes'` from apps/daemon: 1 passed, 13 assertions, exit 0. Disposable real routed worktree: ready status, parent permission denial (EACCES), external directory move, canonical missing descriptor, legacy missing shape, native chat/workspace/link retention and backend ready chat retention, stale-link refusal, then ready after restoring the directory. Permission assertions run for a non-root process and ran in this environment.

Protocol typecheck, six-file scoped Biome and diff whitespace checks passed. Critical source authorization/compatibility review passed; no metadata disclosure defect found. No broad suites, Electron, live host, app restart, commit or PR.

## Removal prerequisite remains separate

Removal is not exposed here. BackendChat currently lacks archive/delete lifecycle state and API. Native removal disposes local chats after removing the tree but before optional prune/branch operations that can fail. The existing workspace channel is ephemeral; durable worker accepted receipts are not a removal progress journal and cannot reconcile a crash after effects but before result persistence. Native reservations are in-memory. A safe removal path therefore needs a durable exact-set backend reservation, native removal journal/progress, and idempotent backend disposition finalization from journalled explicit operations, never from absence on disk. See the separate removal contract draft.

Tested base `abf47e346cdc06672d64ecfb18116fdedc39b3da` plus uncommitted SHA-256:

```text
8688ed5a5708434a95b6cbd6c664f973e5de85faad440d3a7f86a7e4f2a36df5  packages/protocol/src/backendWorkspace.ts
7541a8c1b61485939062f5801c633f3dd8a7c2546c1c2a9147cae524127605e6  apps/daemon/src/backend/worker/binding.ts
7a7aeb9b2d76b378f4f54dd2faae31b23840cc33cf864f7fc8a9c9ccd537b06d  apps/daemon/src/backend/worker/workspace.ts
0b9a77928b276ec090e07875f75218c94445dc519ccbd0df78fa8296c362a550  apps/daemon/src/backend/workspace/sessions.ts
63ce4cf4c7108c349e4dcd1d36373a904428f185cdfa4767217ad32beabb23de  apps/daemon/src/daemon.ts
038fcbfd187f3e25b6f24cd19657dddc4e56897f01f852cfd6ce1f6e2bd55797  apps/daemon/test/backend-chats.test.ts
```
