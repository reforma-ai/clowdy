# Stage 2 read-only pilot review

2026-12-11, macOS, Bun 1.4.4. Tested revision `3927a1bcf3424b4c21ef56a81a27a4a9112feb63` with these uncommitted pilot paths:

- `apps/daemon/src/backend/server.ts`
- `apps/daemon/src/backend/worker/worker.ts`
- `apps/daemon/src/backend/worker/workspacePilot.ts`
- `apps/daemon/src/backend/workspacePilot.ts`
- `apps/daemon/src/daemon.ts`
- `apps/daemon/test/backend-workspace-pilot.test.ts`
- `packages/protocol/src/backend.ts`
- `packages/protocol/src/backendWorkspace.ts`
- `packages/protocol/src/backendWorkspace.test.ts`
- `packages/protocol/src/index.ts`

The plan and unrelated security review documents were also uncommitted but excluded from this review. This evidence file was added after the checks. The reviewer made no source or test changes.

## Assessment

Independent review found one unresolved lifecycle defect. A member grant revoked and restored between the 250 ms validation sweeps can leave an existing session usable: the pilot checks current authorization, but does not retain a grant generation or receive synchronous revocation notification. This violates the intended permanent invalidation of an old session. A durable grant generation or a synchronous invalidation hook is needed; the reviewer found no complete fix confined to the specified pilot source paths. The rapid revoke/re-grant sequence was established by code review, not reproduced against a live host.

The policy classifier includes future SSE and terminal routes, while the live worker capability advertises only health and snapshot. Those policy entries do not establish actual support. The separate ephemeral worker socket avoids durable request replay; the reviewer found no present reason to add or refactor transport layers speculatively. No contract changes were made. The pilot is an intermediate read-only slice, not full workspace support, and `CLO-759` remains incomplete.

## Checks

- `bun run test -- src/backendWorkspace.test.ts` in `packages/protocol`: exit 0, 25 passed.
- `bun run typecheck` in `packages/protocol`: exit 0.
- `bun test test/backend-workspace-pilot.test.ts test/backend-worker-routes.test.ts test/backend-machine-workspace.test.ts test/backend-auth.test.ts --timeout 20000` in `apps/daemon`: exit 0, 36 passed, 252 assertions.
- Independent reviewer ran scoped Biome on the ten pilot paths: exit 0, ten files checked.

Daemon typecheck was not rerun in this review. The earlier pilot evidence records 18 baseline errors in browser/interactive tests and desktop transport files. No full suite, live host, app restart, commit or PR was run. Natural expiry, load saturation, malformed worker results, account disable during a pending read, abrupt network loss and individual revocation triggers remain unverified end-to-end, as described in `stage2-backend-evidence.md`.

## Lifecycle follow-up

A continuation traced the mutation boundaries but made no source changes and ran no checks. Grant deletion is centralized in `apps/daemon/src/backend/store.ts`; account disable and re-enable are also there. Worker credential deletion is in `apps/daemon/src/backend/machines.ts`; client credential deletion also occurs in `apps/daemon/src/backend/auth.ts`. Deleted credentials do not normally return with the same token, but re-enabling an account restores its existing credentials. Grant identity alone therefore cannot prevent revival of an owner session across disable and re-enable.

A durable lifecycle generation would need transactional updates on grant deletion and account disable, an initial schema and migration, and validation by the session. The initial machine schema is in `apps/daemon/src/backend/machineSchema.ts`, outside the paths expressly named for this continuation. An in-memory hook must also handle rollback and multiple store instances. No audit-based shortcut was introduced: authorization should not depend on audit retention. The defect remains unresolved and the earlier checks do not verify a fix.

## Transactional invalidation candidate

This continuation supersedes the unresolved finding above for grant deletion and account disable. On revision `3927a1bcf3424b4c21ef56a81a27a4a9112feb63` plus the uncommitted pilot paths listed above, it also changes `apps/daemon/src/backend/machineSchema.ts` and `apps/daemon/src/backend/store.ts`. Schema v22 introduces transactional per-grant and per-user epochs. Database triggers increment them when a grant is deleted or an account is disabled; sessions capture and compare the member, owner and grant epochs. A restored grant or account cannot revive a session that has observed an epoch change, even when both mutations occur between sweeps. The wire API is unchanged; the database schema version changes to 22.

The rapid revoke/re-grant fixture and owner disable/re-enable fixture passed. The focused daemon command from Checks above was rerun after these changes: exit 0, 37 passed, 254 assertions. Protocol typecheck passed again. `bunx biome check apps/daemon/src/backend/machineSchema.ts apps/daemon/src/backend/store.ts apps/daemon/src/backend/workspacePilot.ts apps/daemon/test/backend-workspace-pilot.test.ts` passed, four files. The v21 migration and transaction rollback have not yet been exercised by dedicated fixtures. No full suite, external host, restart, commit or PR was run. An independent review of this new candidate remains necessary.

## Migration and rollback verification

On the same revision and uncommitted candidate, `apps/daemon/test/backend-upgrade.test.ts` is also changed. The v21 fixture initially exposed that the version gate refused v21; the gate was fixed before the final run. `bun test test/backend-upgrade.test.ts --timeout 20000` in `apps/daemon` then exited 0 with 16 tests and 120 assertions, including v21 upgrade, private backup, and rollback on a migration failure. The owner-session fixture also checks that a rolled-back disable leaves the session usable before a committed disable and restoration invalidates it.

The final focused workspace/auth/worker command exited 0 with 37 tests and 256 assertions. Protocol policy tests exited 0 with 25 passed; protocol typecheck exited 0. Scoped Biome exited 0 on all 13 changed source and test paths. These results supersede the earlier counts and migration gap above.

Credential deletion removes the credential itself; authentication is repeated for the exact session token and worker token. Worker re-pairing rotates the token and peer, while peer replacement drops its sessions. Account disable can restore existing credentials, so its epoch must change on disable; grant deletion likewise changes its epoch before a new grant is possible. No external host or restart was exercised. Independent review of this candidate remains necessary.

## Parent integration check

Reviewed the epoch implementation and migration in the current candidate against the session validation and grant lifecycle. Added the schema 22 upgrade audit event consistently with earlier migrations, extended the existing upgrade assertions, and updated the backend/server README to describe schema 22 and the limited read-only pilot. The session epoch and wire contracts are unchanged.

On base 3927a1bcf plus the pilot, epoch and documentation diff, using macOS/Bun 1.4.4:

- `clowdy with-lock tests -- bun test test/backend-upgrade.test.ts test/backend-workspace-pilot.test.ts test/backend-machine-workspace.test.ts test/backend-auth.test.ts test/backend-worker-routes.test.ts --timeout 20000` from apps/daemon: exit 0, 53 passed, 0 failed, 376 assertions.
- Protocol `bun run test -- src/backendWorkspace.test.ts`: exit 0, 25 passed.
- Protocol `bun run typecheck`: exit 0.
- Scoped Biome: exit 0, 13 files. Git diff check clean.

Read-only pilot accepted as an intermediate slice. No live host or packaged desktop; streaming, files, interactive terminals and all desktop integration remain unfinished.
