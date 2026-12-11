# Routed chat Git reads

Implemented against `ec5400a2f723faf3144b8dace6f9a9435dab21d4` on 2026-12-11, uncommitted. Renderer work by other threads was left untouched.

## Delivered contract

`GET /v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/git/{head,status,changes,branches,file,viewed}`

Each suffix is a distinct negotiated `chat-git-*` operation. The existing native query/result models apply: changes and viewed accept bounded `scope`; file requires a bounded relative `path` and permits native `scope`, `oldPath` and `from`. Changes/file provide the existing list/diff sides rather than inventing another diff API. No local project, folder, workspace, credential or destination is accepted. Legacy negotiation excludes all six operations. Deadlines match native Git reads (75 seconds).

Admission requires an owned live full-machine session, owner or explicit grant, readable backend chat, canonical machine match and ready chat. Canonical folder/mode comes from the backend. The receiving worker resolves its current membership and exact persisted chat link, native project/folder/worktree association and ready on-disk place. It derives the finite native read target itself. Native response bytes are buffered, membership/mapping is rechecked against the pinned descriptor, and only then may the response leave. Backend authority is checked again before response release and pending requests remain subject to session revocation. Missing/stale mapping returns conflict with no descriptor; pending/not-ready backend state returns its explicit state. Requests are never replayed or retried locally.

## Viewed mutations deferred

No viewed set/clear capability is advertised or implemented. A stale `expectedPlace` write is rejected as an unsupported operation, rather than trusted or silently ignored. The concrete prerequisite is an authorization admission handshake at the worker's mutation boundary: native viewed-mark handling awaits Git scope/base reads before its SQLite write, while session revocation currently cancels the transport but cannot validate backend authority synchronously at that write. Supporting it by stripping the machine-session header or relaxing `machineRefusal` would bypass the existing linked-project policy. The permitted reads-first alternative was used.

No commit/discard, branch/stash, workspace mutation, explicit network Git or PR action is admitted. Native linked-project write guards remain unchanged. Repository-native read filters retain native behavior; this does not claim sandboxed or network-isolated Git execution.

## Checks

- Disposable routed-chat integration passes: actual file/status data on two distinct worktrees in the same local project, parity with native head/status/changes/branches/viewed, file contents, owner/granted access, scoped session denial, private other chat, wrong machine/Space, missing/stale/cross-backend mapping, revocation, and unchanged native linked viewed-write denial
- Focused protocol Vitest: 222 passed, exit 0
- Protocol typecheck: passed, exit 0
- Scoped Biome for seven changed source/test files: passed, exit 0
- Daemon typecheck: exit 1 with existing diagnostics outside changed paths in browser-electron and interactive-execution-diagnostics tests plus imported desktop transport/filesystem types; no changed-path diagnostics
- Independent read-only review found a deadline mismatch; adding all six operations to the slow-read set corrected it
- Combined focused daemon tests: 18 passed, 309 assertions, exit 0; final membership-check follow-up: 1 passed, 53 assertions, exit 0

No full suite, live host, app restart, commit or PR. In-flight mapping/visibility mutation during a deliberately stalled Git read was not separately exercised; before/after checks were reviewed in source. Viewed mutations and renderer use of these new routes remain future work.

Final commands: `bun test ./test/backend-chats.test.ts ./test/backend-workspace-operations.test.ts --timeout 20000` from `apps/daemon`; membership-check follow-up reran `backend-chats.test.ts -t "full machine sessions resolve"` successfully (53 assertions, exit 0). `git diff --check` passed.

## Changed-file SHA-256

```text
805ec8a0fc3f392bbeb5b762745ce85dbc068da08119de9fb8da98d35fe2f726  packages/protocol/src/backendWorkspace.ts
690cb2e49daccb5226496d673a439c9d02cd84b4e84b375554ac435a735b60d1  packages/protocol/src/backendWorkspace.test.ts
bd748d5c977c0bc68055789b2265cded62c185ed75a7ab37e028e3d9df93c08a  apps/daemon/src/backend/worker/gitReads.ts
17413696991a2bae54433720e1a3a4d989d76f04864e33a66177c18ffb9d8fe4  apps/daemon/src/backend/worker/workspace.ts
d6d6ae0724611131cd28bb9dd9bcbd391ad35e685ff1356cae4f7bc60c551b3a  apps/daemon/src/backend/workspace/sessions.ts
b5d63bf74605143544c4ef54c30d423755a02b3eace939e24533cad64244f25b  apps/daemon/src/daemon.ts
fcab182068a31b1edfaed7364e6adcd1df1d44e67d71c7509b545ccfc09ff207  apps/daemon/test/backend-chats.test.ts
```
