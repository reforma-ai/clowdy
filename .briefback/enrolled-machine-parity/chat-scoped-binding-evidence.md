# Full-trust chat binding prerequisite

Implemented on 2026-12-11 against `284c1fb5ec3f1a27b65262568db79ee8b4ba73fb`, with the backend/protocol changes below uncommitted. Other agents' desktop changes were excluded.

## Contract

`GET /v1/workspace-sessions/:session/spaces/:spaceId/chats/:backendChatId/binding`

The negotiated finite operation is `chat-binding`. It takes no query or body. Legacy workers do not advertise it and requests fail closed. It does not introduce a native HTTP route or a general proxy.

The existing session still requires machine ownership or an explicit full workspace grant. The backend additionally uses the existing chat read authorization, verifies its canonical machine matches the session and supplies its canonical folder and workspace mode to the worker. It repeats authorization before releasing a response and while requests remain active. Pending creation returns `{state: 'pending'}`; other non-ready backend states return `{state: 'not_ready'}`.

The worker resolves only the receiving membership's backend ID and exact persisted chat link. It checks project-to-Space linkage, portable folder identity, the native chat's project/folder, and the configured folder root or the provisioner's deterministic managed root. A worktree must be the native chat's recorded workspace, belong to that project and folder, be ready, and exist on disk. Missing/stale links return `{state: 'missing'}`. An unprepared worktree returns `{state: 'not_ready'}`. Neither case returns local IDs or paths or falls back to a local chat/root checkout.

A ready result includes only `projectId`, local `chatId`, folder `{id,path}` and the existing native `ChatWorkspace` when present. It excludes transcript, project settings, credentials and folder settings. Existing write guards are unchanged. This is full-trust binding resolution; scoped members receive no filesystem authority.

## Verification

- Protocol focused Vitest: 221 tests passed, exit 0
- Protocol typecheck: passed, exit 0
- Scoped Biome across all nine changed source/test files: passed, exit 0
- Disposable routed-chat integration: passed, 19 assertions, exit 0
- Final combined focused daemon run: 32 tests passed, 426 assertions, exit 0 (`bun test ./test/backend-chats.test.ts ./test/backend-workspace-sessions.test.ts ./test/backend-workspace-operations.test.ts --timeout 20000` from `apps/daemon`)
- `git diff --check`: passed, exit 0
- Daemon typecheck: exit 1, with errors outside these changes in `browser-electron.test.ts`, `interactive-execution-diagnostics.test.ts` and imported desktop renderer transport/filesystem types; no resolver or changed test diagnostics remain

The new integration runs a real disposable backend and enrolled native daemon, creates a routed chat with a real worktree, and resolves its actual local descriptor. It verifies owner and explicitly granted member access, scoped/no-grant denial, another member's private chat denial, wrong machine and Space, missing and stale links, a project linked to another backend, pending and unprepared states, and grant revocation. Pending and unprepared states are injected into disposable persisted records after creation. Existing workspace operation tests exercise old-worker negotiation and the absence of a fallback.

The first combined run exposed an invalid pending-state fixture: chat reconciliation restored the completed creation. The fixture now isolates the pending record from that completed command; the focused rerun and final combined run passed.

An independent read-only review found no confirmed authorization or correctness defect. Its suggestion to recheck canonical folder/mode before releasing a response was applied.

No full suite, live host, app restart, commit, PR or desktop modification was performed. Renderer integration and scoped-member policy remain separate work.

## Tested file hashes (SHA-256)

```text
2da544579266fbabd23422f1f1f0798e265d978a5a9a32b5da25680443041d32  packages/protocol/src/backendWorkspace.ts
56594a915990e971adc1249716911c628a894479b604330ad560b5021e923c5a  packages/protocol/src/backendWorkspace.test.ts
a5a63b9dab489467eddce42ac17b4d42c01c631be1ad2bac764cb893b57e1b56  apps/daemon/src/backend/worker/binding.ts
44cdf37ed5723d144b81f37e197037e8aa66bcb42cc2f9b89c4b158d0993988f  apps/daemon/src/backend/worker/workspace.ts
f2f6ee10375be21550c103df99391b87fbcea9519c1634564e22923c3188f1b5  apps/daemon/src/backend/workspace/sessions.ts
22cc6c7f1e6db1e23ab95d16ed5cdb54a305ab6b97b8625b3a8382e5948213c7  apps/daemon/src/backend/server.ts
3274b1e04e6f9468581ce091d7afb426dce186847394e09b9c8c05a69dd5ac9b  apps/daemon/src/daemon.ts
1df7cf01b9e075bf018d31337b7e4065bcf80f3740e31db4b6a9da0dda736ce5  apps/daemon/test/backend-chats.test.ts
13fbf58429107b36bc8abc46b5ac319e2ad92c8843df8a76087a279a5b91679c  apps/daemon/test/backend-workspace-sessions.test.ts
```
