# Routed viewed mutations and admission

Implemented on the current backend slice after `b7e0fe12e`, uncommitted. Renderer work was excluded.

## Contract and boundary

Two separately negotiated operations: `chat-git-viewed-set` (`POST`) and `chat-git-viewed-clear` (`DELETE`), both at `/v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/git/viewed`, with strict JSON. Required fields are `expectedPlace: {projectId,chatId,folderId,workspaceId: string|null}`, `scope`, `path`; set also requires `revision`. The local IDs are equality preconditions only. The worker derives authority and target exclusively from its receiving membership, exact backend chat link and native records. Unknown fields and methods fail closed; legacy workers do not negotiate these operations.

Backend full-machine owner/grant and readable chat authorization applies before dispatch, at mutation admission and before releasing the response. Worker validates membership, canonical mapping and expected place before asynchronous validation. It reuses native path/revision validation, place resolution, cached PR base hint, `viewedScopeKey` and SQLite viewed storage. It performs no network Git/PR action.

After the asynchronous validation finishes, the worker requests one-shot admission over the existing request channel. The backend revalidates the current session, peer, machine grant, readable chat and canonical folder/mode, then marks the request admitted and sends its acknowledgement. It rejects an unsolicited/repeated admission or a successful mutation response without admission. Disconnect, timeout and cancellation reject a pending worker admission. There is no retry.

**Start is linearized at backend admission**, not at the later physical SQLite write. Revocation before admission refuses the action. A request admitted before revocation may finish, even if its acknowledgement reaches the worker after the backend grant changes. This is the permitted started-operation behavior; it does not promise distributed instantaneous cancellation. Immediately after admission, the worker checks cancellation, current membership and the entire pinned descriptor again. That final check and the transaction have no asynchronous gap.

Native `machineRefusal` and ordinary linked-project command policy were not loosened. This is a dedicated finite dispatcher into native viewed primitives. No caller-supplied path/ID is used as a target. Viewed marks remain shared native state, not per-user state.

## Scope left out

Selected commit/discard are intentionally absent. Their existing native services own asynchronous queues and validation; each needs the admission callback inserted inside its serialized mutation boundary and independent queued/revocation checks. The synchronous viewed transaction verifies only the viewed boundary. No commit/discard, branch/stash/worktree mutation, network Git or PR capability is advertised here. No repository credentials or Git authorship settings are changed.

## Verification

- Real disposable backend and enrolled daemon, routed worktree integration: 61 assertions passed, exit 0
- Owner and granted member viewed set/clear, stale expected workspace denial, no sibling-worktree mark, native linked viewed-write denial, scoped session denial, private chat/machine/Space/read mapping checks and revoked-session write denial covered by that fixture
- Protocol focused Vitest: 223 tests passed, exit 0; strict body and legacy negotiation cases included
- Protocol typecheck: passed, exit 0
- Scoped Biome: passed, exit 0
- Daemon typecheck: exit 1 on existing errors outside changed paths (browser-electron, interactive-execution-diagnostics and imported desktop transport/filesystem types); no changed-path diagnostics
- Independent review identified missing post-body/pre-dispatch chat authorization; corrected before completion
- Admission-specific disposable backend/fake-peer test: 1 passed, 11 assertions, exit 0; covers success without admission, session removal before admission, visibility removal before admission, and duplicate admission
- Full focused workspace-session file: 15 passed, 160 assertions, exit 0; visibility-removal follow-up passed separately

No full suite, live host, app restart, commit or PR. Commit/discard admission and renderer integration remain separate work.

Tested base: `176cba081e32c9062fe43390fbe14cff66000c56` plus the following uncommitted files (SHA-256).

```text
6dd660db0fa715c4700988a7c3dc4dbe207e2bdefc53179e55862e7082d30aac  packages/protocol/src/backendWorkspace.ts
67a336fe18e05f2643e21de6962492c8fa52dba77702f069da73a1212acb05ab  packages/protocol/src/backendWorkspace.test.ts
4a226a481af536140bba08b1a02a16684177719775f16412a5679a7bb7828b21  apps/daemon/src/backend/worker/gitViewed.ts
38840dcaf97897869a1417626178a23ef9bfee10b961cd9d39f331d504fc2fb7  apps/daemon/src/backend/worker/workspace.ts
0de713219cfe050d51812f085d429ed92c1b9da9c954f13e60e6e8a7bda2f112  apps/daemon/src/backend/workspace/sessions.ts
12e95b27c898404631c4b3bc1ab1e3245b756cb991321998eb6bc4c3ff483f64  apps/daemon/src/daemon.ts
9109491a4180d50c31c36ad8ee4190013b147a54c228e0961f58b51d8bf7d14c  apps/daemon/test/backend-chats.test.ts
ca39b6895ded7a76516d5d22d4825fb8804d5d49531ac4e4f2745e2930eeb30e  apps/daemon/test/backend-workspace-sessions.test.ts
```
