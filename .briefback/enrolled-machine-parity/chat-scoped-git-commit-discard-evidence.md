# Routed selected commit and discard

Backend slice after `a36512ef1`, 2026-12-11, uncommitted. Renderer files were left untouched.

## Contract

Two explicit negotiated operations: `chat-git-commit` and `chat-git-discard`, both POST at `/v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/git/{commit,discard}`. Strict JSON requires the existing `expectedPlace` equality precondition and a nonempty bounded array of folder-relative selected paths. Commit additionally requires a bounded message. No conclude, native target IDs, credentials, remote or extra fields are accepted. Legacy workers do not advertise these capabilities. Deadlines reuse native write timing.

Existing full-machine owner/granted session and readable-chat authority applies before dispatch, at one-shot admission and before response release. The worker derives the actual project/chat/folder/worktree from its own current membership and canonical binding. It compares expectedPlace and the pinned full descriptor before queueing, at admission, and synchronously after final asynchronous native validation.

The native services retain their existing write queue and validation. Commit admission is after selection, unsettled-operation checks, environment/signing preparation and staging inspection, immediately before add/commit; it is outside rollback handling, so rejected admission cannot reset someone else's staging. Discard admission is after selection, containment/conflict checks and environment preparation. File stamps are checked again after admission before the final synchronous mapping check and restore/remove operation.

Admission at the backend is the mutation-start linearization point. Revocation before admission denies queued work. An already admitted operation may finish; native Git is not killed or replayed because a client disconnects. Repository-native hooks, signing, author configuration and filters retain machine behavior. Backend actor authorization does not import that actor's credentials or change Git authorship. No explicit network Git, PR, branch/stash, worktree lifecycle or whole-operation conclude capability is added. Native machine linked-project write guards remain unchanged.

## Verification

- Real disposable backend/enrolled daemon integration: 78 assertions passed, exit 0. Selected commit leaves unrelated file uncommitted, selected discard restores its file, granted-member discard works, stale expectedPlace refuses, sibling worktree stays unchanged, and commit/discard queued behind the native write lock refuse after grant revocation with the file intact
- Existing disposable fixture also checks scoped denial, private chat, wrong machine/Space, missing/stale/cross-backend mapping and unchanged linked native viewed-write refusal
- Protocol focused tests: 224 passed, exit 0; includes strict selected-write schema, conclude/remote/local-target rejection, old-worker negotiation and write deadline
- Protocol typecheck: passed, exit 0
- Scoped Biome and diff whitespace checks: passed, exit 0
- Daemon typecheck: exit 1 with existing diagnostics outside changed paths in browser-electron and interactive-execution-diagnostics tests and imported desktop transport/filesystem types; no changed-path diagnostics
- Independent review found a discard stale-file race introduced by waiting for admission; post-admission stamp revalidation and final synchronous canonical check address it
- Native focused commit/discard suites: 72 passed, 504 assertions, exit 0 (`bun test ./test/git-commit.test.ts ./test/git-discard.test.ts --timeout 20000`). Covers queued rejection without staging/file mutation, admitted completion, conclude refusal and discard stale-file preservation during admission

No full suite, live host, app restart, commit or PR. Renderer wiring is separate. No claim is made that repository hooks or filters are sandboxed or free from network effects.

Tested base: `269f89b6117e3fa392c3082f211aaeaec69bdd94` plus uncommitted files, SHA-256:

```text
6b120d0468fc034ddb69c281daec87b0662fab5f297a110bd9f1878f31e39cba  packages/protocol/src/backendWorkspace.ts
d739378f1a2130e88dd1c114d2a218bc15345a49784e44b09c271e7418ac8103  packages/protocol/src/backendWorkspace.test.ts
0263320db0662fa2f3a65153df7c18b8fcbe99fc45a7e10889145e4298f7cf1c  apps/daemon/src/backend/worker/gitActions.ts
25783774d34b0f3bbea5e8f130bfae2c792e2abe444c978c86518c69d8213263  apps/daemon/src/backend/worker/workspace.ts
8d09f5fb6b001f2ca9a8604f949c77d56bf7f4c6798bb79c915af8f6972fab33  apps/daemon/src/backend/workspace/sessions.ts
d0c9bdccb35882b628b13d43cdb88a370b8b041f31891d8934712aeb2959415c  apps/daemon/src/daemon.ts
86847fd27882fc7bd2a1e0aca875353b06ff82017200a5334d557d4314693a2f  apps/daemon/src/git/commit.ts
a106d0d880479d623694a238798b69bf7addf945463b3efc375cb871640cfc58  apps/daemon/src/git/discard.ts
baaa1f7d90ab2eb22a787c2cb08bd7d6f169828b10e149724f1e6061e99847cc  apps/daemon/test/backend-chats.test.ts
52a8aca0a519f2bbea5d3f1438d29a406422f23f3ea7a475031559095ee3f7a9  apps/daemon/test/git-commit.test.ts
7144f18611d625e1109fb4fa1ac5a68f2177baee8e02774ceec7f18662a6e3a2  apps/daemon/test/git-discard.test.ts
```
