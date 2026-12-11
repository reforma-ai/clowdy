# Stage 1 independent review

Reviewed 2026-12-11 on macOS, Bun 1.4.4, revision `3517bdc687145822271f2fe1cc5125edd3db4018` on `clowdy/dev`. Candidate: uncommitted changes to `packages/protocol/src/backend.ts`, `apps/daemon/src/backend/{machineSchema,machines,store,server}.ts`, both backend README files, `apps/daemon/test/backend-upgrade.test.ts`, and untracked `apps/daemon/test/backend-machine-workspace.test.ts`. This review adds only this report. Unrelated untracked security review files were excluded.

## Assessment

No confirmed in-scope defect found; no production fixes made. The authorization function accepts a client principal, checks current machine usability, and grants owner access or an explicit grant bound to the current Organization with both accounts active and the owner still a member. Credential validity must be established by its caller; a future transport must close active sessions when credentials are revoked as well as when grants or eligibility end. Credential rotation and sign-out do not delete persisted grants.

The v20 to v21 migration creates an empty grant table in a transaction after a private backup, preserving existing scoped shares. Revocation is transactional with share, membership, account and enrollment changes; restoring access does not recreate grants. The focused tests cover persistence, rollback, explicit grant and revocation paths, and scoped access. The structure is proportionate to the contract; no broader refactor was warranted. The transport and its session lifecycle do not exist yet.

Contract introduced by the candidate: optional `BackendMachineView.workspace` with `owner`, `granted` or `none`; owner-only PUT and DELETE `/v1/machines/:id/workspace-grants/:userId`, with versioned OS-account confirmation on PUT; grant and revoke audit actions; `BackendMachines.authorizeWorkspace` for future transport; schema version 21 and an initially empty `machine_workspace_grants` table. Existing scoped Space grants are unchanged.

## Checks

- `clowdy with-lock tests -- bun test test/backend-machine-workspace.test.ts test/backend-upgrade.test.ts test/backend-machines.test.ts test/backend-access.test.ts test/backend-auth.test.ts test/backend-invitations.test.ts --timeout 20000` in `apps/daemon`: exit 1, 68 passed and one failed. The invitation v13 fixture fails because `user_profiles` already exists; the implementer's evidence records the same failure on clean `3517bdc68`. All workspace, upgrade, machines, access and auth tests passed in this run.
- `bun run typecheck` in `packages/protocol`: exit 0.
- `bun run typecheck` in `apps/daemon`: exit 1, 18 errors in unrelated browser/interactive tests and desktop transport files; the implementer's clean-revision evidence records the same baseline.
- `bunx biome check packages/protocol/src/backend.ts apps/daemon/src/backend/machineSchema.ts apps/daemon/src/backend/machines.ts apps/daemon/src/backend/store.ts apps/daemon/src/backend/server.ts apps/daemon/test/backend-upgrade.test.ts apps/daemon/test/backend-machine-workspace.test.ts`: exit 0.

No full suite, live host, running app restart, workspace transport, or active-session revocation was checked. No commit or PR was made. Stage 2 must validate credentials for the session lifetime and promptly close sessions on credential revocation and grant/eligibility changes.
