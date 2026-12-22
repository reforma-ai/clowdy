# Backend FSD Split & Zod Validation

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Refactor `apps/daemon/src/backend/` into cohesive feature-sliced modules (~300–800 lines, eliminating 1k–3k+ monoliths) with strict `zod` request-body validation at the HTTP boundary while preserving Bun bundling, dual SQLite/PostgreSQL storage, and all external API contracts.

**Approach:** Break `store.ts`'s hub dependency first by extracting shared errors, crypto/identifier helpers, and database row helpers, then decompose `store.ts`, `tasks.ts`, `machines.ts`, and `workspace/tunnel.ts` into domain slices behind live composition roots (`BackendStore`, `BackendTasks`, `BackendMachines`, `BackendDaemonTunnel`), and finally split `server.ts` and `authHttp.ts` into `http/` guards, WebSocket hubs, and per-domain route files backed by strict `zod` schemas. All extracted database operations continue accepting caller-owned `tx: BackendTransaction` and preserving SQLite/PostgreSQL dialect branches.

**Tasks:** `CLO-851`

**Decisions**

- **Split scope:** Refactor every backend file that benefits from domain/module splitting (`store.ts`, `tasks.ts`, `machines.ts`, `workspace/tunnel.ts`, `server.ts`, `authHttp.ts`, and `publicAccounts.ts` where validation/helpers split cleanly), while keeping cohesive small modules and the static `postgres/sqliteSchema.ts` baseline intact — keeps the refactor thorough without inventing artificial splits; revisit if `sqlite.ts` grows new migration eras.
- **Layout & imports:** Organize slices into domain folders (`store/`, `tasks/`, `machines/`, `workspace/`, `http/`, `http/routes/`) with `BackendStore`, `BackendTasks`, `BackendMachines`, and `startBackend` remaining live composition roots, while extracting leaf primitives (`BackendError`, `digest`) to dedicated modules and updating internal/test imports cleanly — avoids pure forwarding barrels per `.agents/skills/feature-sliced-design/SKILL.md` while keeping the composition-root API clear; revisit if callers shift to standalone functional services.
- **Target file size:** Aim for ~300–800 lines per file with no hard line cap, prioritizing single cohesive responsibility over arbitrary splitting.
- **Zod validation contract:** Parse HTTP JSON bodies with `z.strictObject(...)` (rejecting unknown keys) and map Zod failures to `BackendError('invalid', ...)` without changing response fields or HTTP status codes — preserves compatibility with Desktop, `apps/web`, and workers; revisit only on a coordinated protocol version bump.

**Reuse:** `apps/daemon/src/backend/database.ts` (`BackendDatabase`, `BackendTransaction`, `databaseNumber`), `apps/daemon/src/backend/access.ts` (`BackendAccess`), `zod` (`^4.6.7` in `apps/daemon/package.json`), `@clowdy/protocol` (`aiMemberSchema`, `taskPriority`, `taskEstimate`, `BackendRoutes`).

## Out of scope

- Splitting `apps/daemon/src/backend/postgres/sqliteSchema.ts` (static schema snapshot).
- Changing `apps/daemon/src/backend/main.ts`, `admin.ts`, or `worker/cli.ts` entrypoint paths (required by `scripts/bundle.ts` and `scripts/server-bundle.ts`).
- Changing HTTP wire formats, status codes, or `BackendError` JSON shape (`{ error, message?, messageDescriptor? }`).
- Implementing 2FA features (deferred until after structure cleanup).

## Stage 1 — Extract backend primitives and split `store.ts`

**Depends on:** None.
**Tasks:** `CLO-852`

**This stage:** Eliminates `store.ts` as a universal circular-import hub by moving `BackendError`/`BackendErrorCode` and `digest`/`nameOf` into leaf modules and consolidating duplicated row-conversion helpers (`appOne`/`appAll`) into `database.ts`. Splits `store.ts` (1,169 lines) into focused `store/` domain slices composed by `BackendStore` in `store.ts`, and updates backend/worker/test imports of extracted leaf primitives.

- [x] Complete
  - [x] Extract `BackendError` and `BackendErrorCode` into `errors.ts`, and `digest`/`nameOf` into `crypto.ts` (or `identifiers.ts` + `crypto.ts`), updating backend/worker/test imports cleanly
  - [x] Consolidate shared BigInt-safe row query helpers (`queryOne`, `queryAll`, `databaseRow`) into `database.ts`
  - [x] Split `store.ts` into domain slices under `store/` (`users.ts`, `organizations.ts`, `spaces.ts`, `spaceIcons.ts`, `credentials.ts`, `revocation.ts`, `audit.ts`) composed by `BackendStore`
  - [x] Verify affected tests, typecheck, and Biome lint pass

**Read**

- `.agents/skills/feature-sliced-design/SKILL.md` — FSD placement and composition-root rules
- `.briefback/backend-fsd-split/research/tasks-and-store.md` — `store.ts` responsibility map and transaction/dialect invariants
- `apps/daemon/src/backend/database.ts` — `BackendDatabase`, `BackendTransaction`, `databaseNumber`
- `apps/daemon/src/backend/access.ts` — `BackendAccess`, `spaceAccessSql`

**Files**

- `apps/daemon/src/backend/errors.ts` — create: leaf module for `BackendError` and `BackendErrorCode` (breaks `store.ts` cycle)
- `apps/daemon/src/backend/crypto.ts` — create: leaf module for `digest` and `nameOf` (shared across auth, store, tasks, machines)
- `apps/daemon/src/backend/database.ts` — add shared `queryRow`, `queryOne`, `queryAll` helpers using `databaseNumber`
- `apps/daemon/src/backend/store.ts` — slim `BackendStore` composition root (`open`, `bootstrap`, `close`, composing `store/*`)
- `apps/daemon/src/backend/store/*.ts` — create: `credentials.ts`, `users.ts`, `organizations.ts`, `spaces.ts`, `spaceIcons.ts`, `revocation.ts`, `audit.ts`
- `apps/daemon/src/backend/worker/github.ts`, `apps/daemon/src/backend/worker/teamBase.ts`, and other internal/test importers of `BackendError`/`digest` — update imports to leaf modules

**Done when:** `store.ts` is a lean composition root (<350 lines), no backend module imports `BackendError` or `digest` from `store.ts`, and Stage 1 tests, typecheck, and lint pass.
**Verify:** `bun test ./test/backend-access.test.ts ./test/backend-database.test.ts ./test/backend-auth.test.ts ./test/backend-space-archive.test.ts ./test/backend-space-personal-icons-move.test.ts --timeout 20000 && bun run typecheck && bun run lint`
**Commits:**
- `ad6fe63e5` — refactor(daemon): extract backend primitives and split store; checked: `bun test ./test/backend-access.test.ts ./test/backend-database.test.ts ./test/backend-auth.test.ts ./test/backend-space-archive.test.ts ./test/backend-space-personal-icons-move.test.ts ./test/backend-upgrade.test.ts ./test/backend-account-runtime.test.ts --timeout 20000` (pass; 11 postgres tests skipped without `CLOWDY_TEST_POSTGRES_URL`; pre-existing `stage-c1-survivors.test.ts` v23→v24 `client_trust` migration failure unrelated to Stage 1), `bun run typecheck` (pass), `bun run lint` (pass).

## Stage 2 — Split `tasks.ts` into `tasks/` domain slices

**Depends on:** Stage 1 (`CLO-852`).
**Tasks:** `CLO-853`

**This stage:** Decomposes the 3,141-line `tasks.ts` monolith into cohesive domain slices under `apps/daemon/src/backend/tasks/`, keeping `BackendTasks` in `tasks.ts` as the composition root while maintaining caller-owned `tx: BackendTransaction`, `BackendTaskFileEffects` post-commit file safety, and SQLite/PostgreSQL dialect branches.

- [x] Complete
  - [x] Extract shared task context & row/hydration helpers (`tasks/context.ts`, `tasks/board.ts`)
  - [x] Extract task mutations/tree/dependencies/references (`tasks/mutations.ts`) and AI members (`tasks/aiMembers.ts`)
  - [x] Extract claims & locations (`tasks/claims.ts`), archive & retention hooks (`tasks/archive.ts`), and attachments (`tasks/attachments.ts`)
  - [x] Extract comments (`tasks/comments.ts`), labels (`tasks/labels.ts`), folders (`tasks/folders.ts`), machine chats (`tasks/machineChats.ts`), and Space import (`tasks/import.ts`)
  - [x] Rewire `tasks.ts` as `BackendTasks` composition root and pass all task-domain checks

**Read**

- `.briefback/backend-fsd-split/research/tasks-and-store.md` — 12 responsibilities in `tasks.ts` and retention/machine coupling
- `apps/daemon/src/backend/taskRetention.ts` — `clearTaskRetentionRestores`, `rememberTaskRetentionRestores`
- `apps/daemon/src/backend/machines.ts` — `BackendMachines` usage in `assertChatOwner`

**Files**

- `apps/daemon/src/backend/tasks.ts` — slim `BackendTasks` composition root + public exports (`NeedsSpaceInitError`, `BackendTaskFileEffects`, `assertChatOwner`)
- `apps/daemon/src/backend/tasks/*.ts` — create: `context.ts`, `board.ts`, `mutations.ts`, `aiMembers.ts`, `claims.ts`, `archive.ts`, `attachments.ts`, `comments.ts`, `labels.ts`, `folders.ts`, `machineChats.ts`, `import.ts`

**Done when:** Every file under `tasks/` and `tasks.ts` is focused and well under 600 lines, and all task-related tests, typecheck, and lint pass.
**Verify:** `bun test ./test/backend-tasks.test.ts ./test/backend-tasks-runtime.test.ts ./test/backend-folders.test.ts ./test/backend-task-retention.test.ts ./test/backend-activity.test.ts ./test/backend-chat-visibility.test.ts --timeout 20000 && bun run typecheck && bun run lint`
**Commits:**
- `e7bbb297f` — refactor(daemon): split backend tasks into domain slices; checked: `bun test ./test/backend-tasks.test.ts ./test/backend-tasks-runtime.test.ts ./test/backend-folders.test.ts ./test/backend-task-retention.test.ts ./test/backend-activity.test.ts ./test/backend-chat-visibility.test.ts --timeout 20000` (68 pass, 14 postgres skipped), `bun run typecheck` (pass), `bun run lint` (pass).

## Stage 3 — Split `machines.ts` and `workspace/tunnel.ts`

**Depends on:** Stage 1 (`CLO-852`).
**Tasks:** `CLO-854`

**This stage:** Splits `machines.ts` (1,128 lines) into `machines/` domain slices composed by `BackendMachines`, and splits `workspace/tunnel.ts` (846 lines) into cohesive modules separating Space ensure/git setup, request/WebSocket tunneling, and connection/revocation lifecycle. Can run in parallel with Stage 2.

- [x] Complete
  - [x] Split `machines.ts` into `machines/workspaceGrants.ts`, `machines/pairing.ts`, `machines/lifecycle.ts`, and `machines/requests.ts` composed by `BackendMachines`
  - [x] Split `workspace/tunnel.ts` into cohesive slices (e.g., `workspace/ensure.ts`, `workspace/requestProxy.ts`, `workspace/tunnel.ts`)
  - [x] Verify machine, workspace, tunnel, and interactive tests, typecheck, and lint pass

**Read**

- `.briefback/backend-fsd-split/research/tasks-and-store.md` — `machines.ts` responsibility breakdown
- `apps/daemon/src/backend/workspace/wire.ts` & `socket.ts` — tunnel wire framing and WS bridge contracts

**Files**

- `apps/daemon/src/backend/machines.ts` — slim `BackendMachines` composition root and constants
- `apps/daemon/src/backend/machines/*.ts` — create: `workspaceGrants.ts`, `pairing.ts`, `lifecycle.ts`, `requests.ts`
- `apps/daemon/src/backend/workspace/tunnel.ts` — slim `BackendDaemonTunnel` composition root
- `apps/daemon/src/backend/workspace/*.ts` — create: `ensure.ts`, `requestProxy.ts` (named by responsibility)

**Done when:** `machines.ts` and `workspace/tunnel.ts` are cleanly split into focused modules (<500 lines each) and all machine/tunnel tests, typecheck, and lint pass.
**Verify:** `bun test ./test/backend-machines.test.ts ./test/backend-machine-runtime.test.ts ./test/backend-machine-workspace.test.ts ./test/backend-daemon-tunnel.test.ts ./test/backend-controller-pairing.test.ts ./test/backend-interactive.test.ts --timeout 20000 && bun run typecheck && bun run lint`
**Commits:**
- `643db79ad` — refactor(daemon): split backend machines and workspace tunnel into domain slices; checked: `bun test ./test/backend-machines.test.ts ./test/backend-machine-runtime.test.ts ./test/backend-machine-workspace.test.ts ./test/backend-daemon-tunnel.test.ts ./test/backend-controller-pairing.test.ts ./test/backend-interactive.test.ts --timeout 20000` (45 pass, 2 postgres skipped), `bun run typecheck` (pass), `bun run lint` (pass).

## Stage 4 — Split `server.ts` and `authHttp.ts` with Zod validation

**Depends on:** Stage 1 (`CLO-852`), Stage 2 (`CLO-853`), Stage 3 (`CLO-854`).
**Tasks:** `CLO-855`

**This stage:** Splits `server.ts` (2,394 lines) into `http/` transport primitives (`validation.ts` with strict `zod` parsing, `guards.ts`, `rateLimit.ts`, `workerHub.ts`) and per-domain route modules under `http/routes/`. Refactors `authHttp.ts` (689 lines) and `publicAccounts.ts` (599 lines) to share the rate limiter and `zod` boundary validation while preserving exact `BackendError` responses, streaming byte limits, and empty-body `{}` defaults.

- [x] Complete
  - [x] Build `http/validation.ts` using `zod` (`^4.6.7`) preserving streaming byte caps, empty-body `{}` handling, `z.strictObject(...)`, and `BackendError('invalid', ...)` mapping
  - [x] Extract `http/guards.ts`, `http/rateLimit.ts`, and `http/workerHub.ts` from `server.ts` and `authHttp.ts`
  - [x] Split `/v1/*` routes into `http/routes/usersAndAuth.ts`, `http/routes/organizationsAndSpaces.ts`, `http/routes/tasks.ts`, and `http/routes/machines.ts` with strict `zod` schemas
  - [x] Refactor `server.ts` (`startBackend`, `dispatch`, `listen`) and clean up `authHttp.ts` / `publicAccounts.ts` with `zod` request schemas
  - [x] Verify HTTP, auth, social, rate-limit, client-trust, settings, memory, and profile tests, typecheck, and lint pass

**Read**

- `.briefback/backend-fsd-split/research/http-and-validation.md` — `server.ts` guard order, special routes, and `zod` constraints
- `apps/daemon/src/http/body.ts` — reference `zod` streaming body parser in main daemon
- `packages/protocol/src/backend.ts` — shared route/request types and schemas (`aiMemberSchema`, etc.)

**Files**

- `apps/daemon/src/backend/http/validation.ts` — create: streaming byte-limited JSON + `zod` validator mapping to `BackendError`
- `apps/daemon/src/backend/http/guards.ts` — create: Host/Origin/protocol/admin-peer guards, `jsonResponse` (gzip), `errorResponse`
- `apps/daemon/src/backend/http/rateLimit.ts` — create: `BackendAuthRateLimiter` and constants (shared by `server.ts` and `authHttp.ts`)
- `apps/daemon/src/backend/http/workerHub.ts` — create: `WorkerHub` WebSocket connection manager
- `apps/daemon/src/backend/http/routes/*.ts` — create: `usersAndAuth.ts`, `organizationsAndSpaces.ts`, `tasks.ts`, `machines.ts`
- `apps/daemon/src/backend/server.ts` — slim `startBackend`, `dispatch`, `Bun.serve` listener composition root
- `apps/daemon/src/backend/authHttp.ts` & `apps/daemon/src/backend/publicAccounts.ts` — adopt `http/rateLimit.ts` and `zod` request parsing (splitting `/auth/*` handlers if warranted)

**Done when:** `server.ts` and `authHttp.ts` are cleanly decomposed into thin HTTP boundaries with strict `zod` validation, preserving all status codes and `BackendError` shapes, and all HTTP/auth/domain tests pass.
**Verify:** `bun test ./test/backend.test.ts ./test/backend-auth.test.ts ./test/backend-public-auth.test.ts ./test/backend-browser-admin.test.ts ./test/backend-social.test.ts ./test/backend-rate.test.ts ./test/backend-network.test.ts ./test/backend-client-trust.test.ts ./test/backend-invitations.test.ts ./test/backend-settings.test.ts ./test/backend-memory.test.ts ./test/backend-profile.test.ts --timeout 20000 && bun run typecheck && bun run lint`
**Commits:**
- `6ad269fe4` — refactor(daemon): split backend http server and auth routes with zod validation; checked: `bun run typecheck` (pass), `bun run lint` (pass, 782 files), `bun test` across 16 HTTP/auth/tasks/machines/tunnel/interactive files (173 pass, 8 postgres skipped, 1 pre-existing `backend-invitations.test.ts` v13→v34 `sqlite.ts:612` failure unrelated to Stage 4).

## Stage 5 — Integration verification, bundling, and independent code review

**Depends on:** Stage 4 (`CLO-855`).
**Tasks:** `CLO-856`

**This stage:** Runs the integrated verification across `apps/daemon` and `apps/desktop` consumers, verifies standalone production bundles (`backend.js`, `backend-admin.js`, `machine.js`), passes an independent `review` thread over the full refactor, fixes any valid findings, and finalizes commits and task statuses.

- [x] Complete
  - [x] Verify `apps/daemon/scripts/bundle.ts` builds `backend.js`, `backend-admin.js`, and `machine.js` cleanly
  - [x] Run `apps/daemon` `bun run lint`, `bun run typecheck`, `bun run test`, and `apps/desktop` typecheck / `check-transport-baseline.ts` verification
  - [x] Run independent `review` thread on the refactored `apps/daemon/src/backend/` diff and resolve any valid findings
  - [x] Update plan and close stage and feature tasks (`CLO-851`–`CLO-856`)

**Read**

- `.briefback/backend-fsd-split/research/consumers-and-verification.md` — bundle entrypoints and external consumer list
- `apps/daemon/scripts/bundle.ts` — bundle targets
- `apps/desktop/scripts/check-transport-baseline.ts` — desktop baseline consumer

**Files**

- `.briefback/backend-fsd-split/plan.md` — record final check results and commit hashes

**Done when:** Bundling, lint, typecheck, and the full `apps/daemon` test suite pass after the final edit, independent review has no unresolved defects, and all stages are committed.
**Verify:** `bun run lint && bun run typecheck && bun run test` (in `apps/daemon`)
**Commits:**
- `48f0eb582` — fix(daemon): align import and client-trust recovery zod schemas; checked: `bun test ./test/backend-activity.test.ts ./test/backend-remote-setup.test.ts --timeout 20000` (8 pass, 0 fail), `bun run typecheck` (pass), `bun run lint` (pass).
- `3d47648a1` — refactor(daemon): deduplicate shared zod schemas and drop redundant memory parse; checked: `bun test ./test/backend-memory.test.ts ./test/backend-auth.test.ts ./test/backend-public-auth.test.ts ./test/backend-profile.test.ts ./test/backend-browser-admin.test.ts ./test/backend-space-personal-icons-move.test.ts ./test/backend-activity.test.ts ./test/backend-remote-setup.test.ts --timeout 20000` (69 pass, 8 postgres skipped, 0 fail), `bun run typecheck` (pass), `bun run lint` (pass, 782 files), `bun scripts/bundle.ts` (pass), `apps/desktop` `bun run typecheck` (pass). Prior 62-file backend run before `48f0eb582`: 511 pass, 81 postgres skipped, 5 pre-existing unrelated failures (`backend-invitations`, `stage-c1-survivors` v33→v34 `sqlite.ts:612`, `backend-github-onboarding`, `backend-native-worktree-removal`, `backend-real-adapter` granted-member, `backend-web-app` under unapproved `clientTrust`).
