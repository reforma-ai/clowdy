# Durable backend worktree-removal foundation

Implemented and tested; no removal route, negotiated capability or native filesystem operation is exposed.

## Durable model

Backend schema v23 adds `worktree_removal_operations`, exclusive `worktree_removal_reservations` keyed by backend chat, and `backend_chat_dispositions`. Upgrading v22 writes a recoverable private backup first, then installs schema/version/audit in a transaction. Existing chats remain intact. Older binaries refuse the new schema version rather than bypassing lifecycle guards.

`backend/worktreeRemovals.ts:BackendWorktreeRemovals` provides internal transactional primitives:

- `reserve(actor,{machineId,disposition,scope,participants})`: canonicalizes a nonempty unique confirmed set, independently requires full machine access, writable Space and readable ready worktree chat for every participant; stores backend snapshots, scope and fingerprint; overlapping chat reservations refuse
- `admit(actor,id,participants)`: creator-only, exact confirmed set and reservation ownership, current authority and canonical snapshots must match. Grant/user/owner epochs are snapshot-pinned, so revoke-and-regrant cannot revive a queued intent. Only then does state become started
- `refuse(actor,id)`: releases only reserved, not started, operations. Started operations cannot be rolled back by a timeout or client retry
- `recordProgress(worker,id,evidence)`: exact backend/machine worker, operation fingerprint and stable journal identity; persists monotonic tree-removed/local-disposed progress and partial error details while retaining reservations
- `finalize(worker,id,evidence)`: requires started explicit intent and complete local disposition/tree removal evidence for the same journal/set; atomically records archive/delete tombstones for all participants, final outcome and reservation release. Identical finalization is idempotent; contradictory outcomes fail. An admitted operation can finalize after the initiating client's grant is revoked
- Authorized `get` and worker `pending` support reconciliation queries, not execution or replay

Participant local IDs are stored confirmed preconditions, not verified native authority. The backend independently validates portable chat identity and authorization; exact native participant completeness, mapping attestation, and durable journal evidence must be supplied by the future worker lifecycle bridge. The primitives stay internal until that exists. There is no general token or arbitrary command API.

## Backend disposition behavior

Archived chats expose optional `BackendChat.archivedAt`; history remains readable and ordinary mutations refuse. Deleted chats are logical tombstones: normal get/list/items/task activity and worker linked-task reads refuse/omit them, and transcript ingest ignores new deleted-chat entries. The generic serializer also prevents idempotent old command results from returning deleted metadata. Physical content purge/retention is not implemented by this foundation; retained rows preserve operation reconciliation references.

Active reservations block conflicting BackendChats mutations and existing canonical workspace mutation dispatch/admission; history reads and worker outcome reconciliation remain available. Ordinary native machine guards are unchanged. Worker native path reservations, all auxiliary task/attachment cleanup and end-to-end lifecycle reconciliation remain part of the native-journal integration, not claimed complete here. Already archived participants may be explicitly reserved for delete/rearchive; their disposition metadata is snapshot-pinned.

## Focused verification

`bun test ./test/backend-worktree-removal-foundation.test.ts --timeout 20000` from apps/daemon: final 3 tests passed, 45 assertions, exit 0. Disposable backend databases only; no native removals.

Coverage: empty/duplicate/wrong Space/folder set refusal; every private participant independently authorized; full grant and overlap checks; reservations survive reopen; exact-set/canonical changes refuse; grant revocation and regrant cannot revive admission; refusal releases pre-start reservations; wrong worker and incomplete evidence refuse; partial progress and reservations persist on reopen; worker finalization after client revoke; archive visibility and mutation refusal; deleted get/items/list/task activity/worker linked-task hiding; identical/conflicting finalize; v22 backup upgrade preserves chats.

Critical review found a deleted task-activity metadata leak, which was fixed and covered by the focused file. Final combined source review passed, including the epoch narrowing. Seven-file scoped Biome and diff whitespace checks passed. Daemon typecheck still exits 1 on existing browser-electron and imported desktop transport/filesystem diagnostics outside this change, with no changed-path diagnostics. No broad suites were run.

## Next prerequisite before exposure

Implement a worker/native journal that records explicit intent before effects, attests the full native affected closure and exact mappings, persists tree/disposition/branch progress, and reconciles backend finalization without replaying destructive Git. Integrate native admission before workflow cleanup or any removal effect. Filesystem absence without such an explicit operation identity remains only broken binding status. The native archive/delete confirmations, active-run, dirty/tree/branch and reservation safeguards must all remain in force.

No renderer edits, Electron, live host/data, app restart, full suite, staging, commit or PR.

Tested base `f84b634b96c871ae411edfcfbe313791f5a9b3b4` plus uncommitted SHA-256:

```text
025f5530f3a24e59309167ed95b62949e75554fd7362cbb60e7850afa8593338  apps/daemon/src/backend/chatSchema.ts
4e8d6ffa78cc411b8d528baa6a199c2667e118f3357fc40b4822e5497cd7a0d9  apps/daemon/src/backend/store.ts
01c291f1b5b5873a8cf3bfeddb3b143d3dd2cd54351a205d1aa033d453e1ccb6  apps/daemon/src/backend/chats.ts
f592cec249a3c865af8674fb49b49cc8370083b2befa690d947be3363c84302f  apps/daemon/src/backend/worktreeRemovals.ts
2f169f0167f1bab9f5784f54c03fe7af640d8a844abbabb0d094507f74424d0a  apps/daemon/src/backend/workspace/sessions.ts
d293850ef177fe7e9f790295025848e0f98b17f7298e3e01d54b00ee6bcf7a81  apps/daemon/test/backend-worktree-removal-foundation.test.ts
7952018bbb14afc16e0decbe15f9d4dc2d726ee8b317d649130be26a041d9f07  packages/protocol/src/backend.ts
```
