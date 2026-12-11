# Routed configured managed servers

Implemented after `4703eec5f`, uncommitted. No renderer or preview relay changes.

## Finite contract

- `GET /v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/servers` negotiates `chat-server-list`
- `POST` at that namespace's `/start` and `/stop` negotiate `chat-server-start` and `chat-server-stop`
- Actions require strict JSON `{expectedPlace: {projectId,chatId,folderId,workspaceId: string|null}, name}` with a configured entry name of 1–100 characters

No caller command, URL, host, port, local target or extra query is accepted. The expected IDs are equality preconditions, never authority. Existing native `ServerList` and `ServerInfo` results are returned, including owned terminal IDs. The list may include configured links; listing does not open or relay them. Unknown entries fail natively. Legacy workers do not negotiate these operations.

Backend machine session ownership/full grant, readable chat, canonical machine/folder/mode and peer checks apply before dispatch, at one-shot admission and before response release. Worker resolves current membership and canonical project/chat/folder/worktree, pins the descriptor and rechecks it before returning. List performs no mutation and no fallback. Start/stop recheck cancellation/membership/mapping/expectedPlace before admission and with a synchronous final validator supplied to the service.

## Native prerequisite

`ServerService` now serializes start AND stop per project/place/name. Each caller obtains its own admission; it cannot inherit a pending start's authorization. Start validates the configured command and external port, requests admission, rereads the entry fingerprint and external port, then invokes the synchronous final validator before terminal cleanup or creation. Denial preserves even an old ended terminal. Stop requests admission before ending the owned process tree/terminal. No-op successes also obtain admission. Commands still execute through native owned terminals, with unchanged output/process handling. External services are never stopped or replaced.

Backend admission is the mutation-start linearization point. Revocation before it refuses queued work; already admitted work may finish without replay. Configuration changes during admission refuse start. This does not sandbox configured repository commands. No preview URL is produced and no arbitrary destination or port tunnel is introduced.

## Verification

- Disposable backend and enrolled worker, actual routed worktrees: 89 assertions passed, exit 0. List equals native service; same configured command in two distinct worktrees starts only in selected place; owned terminal appears, sibling has none; owner and granted-member start/stop pass; stale expectedPlace, private other chat and revoked-session start fail. Existing fixture also exercises scoped/no-grant session denial and wrong machine/Space/cross-backend/stale mappings
- Native `servers-service.test.ts`: 52 passed, 124 assertions, exit 0. Includes independent admission, queued denial, external port/native process ownership, configuration-change and terminal preservation cases
- Protocol focused Vitest: 225 passed, exit 0; strict caller command/host/port/URL/local-ID rejection and legacy negotiation included
- Protocol typecheck: passed, exit 0
- Nine-file scoped Biome and diff whitespace check: passed, exit 0
- Daemon typecheck: exit 1, existing errors outside changed paths in browser-electron/interactive-execution-diagnostics and imported desktop transport/filesystem types; no changed-path diagnostics
- Independent read-only review passed; native runtime behavior was checked separately by the focused tests above

No full suite, live host, app restart, Electron test, commit or PR. Managed preview authorization/relay remains separate design work; this slice does not enable browsing the remote server. Renderer wiring and integrated multi-machine presentation were not checked. Queue denial is directly covered by native service admission tests; a deliberately held service queue with backend grant removal is not separately injected in the routed fixture.

Tested base: `322082311b6ed05fdc1c93407f751c50c224c0aa` plus uncommitted files (SHA-256):

```text
b45e828dfa8dcd3c49880f1738cf53ee490bf1cf076666fb623f9c6a78cfad8e  packages/protocol/src/backendWorkspace.ts
3df57c427f16b2e557c042a3afc9df678bab8e76a777e8357219b58cb56cd9f0  packages/protocol/src/backendWorkspace.test.ts
f4af4897e8b1e290aa5027bd2ebc51c2836223d80a3d9651c67444d85c84f35b  apps/daemon/src/backend/worker/servers.ts
79d620df22e3974fffe94b74723f410af408c3684ad1f5cd6035faac43648b7b  apps/daemon/src/backend/worker/workspace.ts
9d7ae977735e6536952b3766760628f7a92c310e0e173e01ef9c11a5bf674bde  apps/daemon/src/backend/workspace/sessions.ts
4900712863d75297aa5ee2a9d2f70baa87d886f1af95e1d5b6646483e684f66a  apps/daemon/src/daemon.ts
fa0bc76639c1e2c68e9eb0135b3066de02d488fc5fd9a7da96fefa745b6b9d83  apps/daemon/src/servers/service.ts
9eea1ddeda1cab681909f2603f6c902116e22c5caf1a11e52ffca44b0f8896b4  apps/daemon/test/backend-chats.test.ts
de8127fc567054018fa0e86862eb82362578a83563e65df420b2cfed68edd177  apps/daemon/test/servers-service.test.ts
```
