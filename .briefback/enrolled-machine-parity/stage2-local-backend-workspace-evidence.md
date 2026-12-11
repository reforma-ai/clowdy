# Local backend workspace composition

`CLO-759`, 2026-12-11. Base `ab051d6a57aac9a1c0690de68fdef7b78d3ffcc3`, shared `clowdy/dev` worktree. This assignment changes only `apps/desktop/src/main/backends/service.ts`, `workspaceService.test.ts` beside it, and this evidence file. Backend, terminal adapter, renderer, protocol and parent-plan edits belong to concurrent work.

## Main-only interface

`BackendService.openWorkspace(selection, status?)` now accepts `LOCAL_BACKEND_CONNECTION_ID` as well as saved hosted connections. The optional second argument has the existing `WorkspaceConnectionOptions.status` callback type. It receives lifecycle changes only while the managed connection and selection generation are current and the service is open. Replacement, explicit stop and disposal invalidate the generation, so late callbacks (including the stopped adapter's final idle) are suppressed. Listener exceptions are contained and logged without error payloads or credentials. A main caller initiating stop already knows that stop occurred; it must not depend on a final idle notification.

For the local backend, the service validates the selected backend ID and account against the existing local entry, uses `#target` for its private token and loopback endpoint, checks the authenticated backend identity, and verifies the local URL/token binding again after asynchronous resolution. Session creation still carries the immutable selected machine ID; a response for a different machine is refused by the existing adapter. No local daemon fallback or alternate credential source exists. Hosted credentials, CA and SSH resolution retain their prior path.

Every local backend start/refresh invalidates and stops its managed workspace before requesting the backend result. New local opens and resolver continuations are refused while `#localRun` is pending. Replacement credentials, endpoint, account or backend identity therefore require a fresh explicit workspace open after refresh. Unexpected backend/account identity changes also stop and quarantine the connection through the existing disconnect path. A successful local backend refresh clears that local quarantine before a new explicit selection can be validated. No renderer IPC exposes this method, and no renderer activation was added.

## Checks and review

Extended the existing disposable BackendService fixture rather than adding another service. It now supports local startup results, token/backend replacement and delayed refresh. New cases cover local-backed machine reads and lifecycle callbacks, revocation, credential rotation, backend identity replacement, local account mismatch, immutable machine selection, listener exceptions, stale callback suppression, and opening during delayed refresh. Existing hosted sign-out/removal, durable credential and stale-open checks remain in the same suite.

Independent read-only review found the refresh/open race. The `#localRun` guard and delayed-refresh regression were added; the reviewer verified the guard in source and reported no remaining defect. The reviewer did not run tests.

During iteration, a temporary test-fixture return/newline error caused six local fixture tests and typecheck to fail; it was corrected. An earlier desktop typecheck also encountered two concurrent daemon terminal.ts diagnostics (`chunk` possibly undefined); those diagnostics were absent on the final typecheck. No unrelated files were edited to resolve them.

Final commands and results are recorded below. Checks run against concurrent uncommitted terminal/protocol work, not just the base revision. No full suite, live host, app restart, commit, PR or task-status update.

Tested source SHA-256:

- `service.ts`: `837fc08107f402300fd018c70f19e17efd7e1fdd18c8860c3f03081e88ca9a46`
- `workspaceService.test.ts`: `e2b21fa997bbc689d2ad360fd181a9f1928f83b3abd5125432e12a8608b7e042`

## Remaining integration

Stage 3 must connect this main seam to RemoteService and explicit selection when transport capabilities permit it. This test fixture supplies local startup results and authenticated session endpoints; it does not launch the real local backend/worker or a packaged application. Hosted/SSH regressions are covered here by existing service tests, not a live SSH host. Endpoint replacement is handled by stopping on every local refresh; the new tests exercise credential and backend identity replacement rather than moving a real listener to another port.

Final checks (all exit 0):

- From `apps/desktop`: `clowdy with-lock tests -- bun run test -- src/main/backends/workspaceService.test.ts src/main/backends/service.test.ts src/main/backends/workspaceConnection.test.ts` — 3 files, 94 tests passed, 17.05 seconds
- From `apps/desktop`: `bun run typecheck` — desktop source and scripts passed
- From root: `bunx biome check apps/desktop/src/main/backends/service.ts apps/desktop/src/main/backends/workspaceService.test.ts` — no fixes
- From root: `git diff --check` — clean
