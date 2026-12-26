# Stage 3 — CLO-901 implementation report

Changes remain uncommitted in the coordinator checkout. Protocol, app, desktop and bundler files were not edited by this stage. One strictly broken `backend-tasks.test.ts` import/assertion was migrated after removing the handler it imported.

## Runtime contract for Stage 4

- Every native daemon `task.*` command, including `task.start`, returns `unavailable` with “Tasks are managed by the collaboration backend”. Agent sessions expose no `task_start`; unlinked legacy projects expose no task tools.
- `chat.create` with `taskId` requires a backend link and the asynchronous command executor. Backend details and durable WorkerStore caches validate the task; archived/canceled tasks are refused. Chat links live in WorkerStore. Sending, compacting/resetting, and rewriting the first message recover task context from WorkerStore rather than local task tables.
- Thread task assignments read backend details, reject archived/canceled tasks and concurrent local assignments, and persist WorkerStore chat links. They create no local SQLite task or run-task link rows.
- Project snapshots always return empty `tasks`, `statuses`, `labels` and `runTaskLinks`; visible WorkerStore `chatTaskLinks` remain. Historical SQLite migrations/tables remain readable for database compatibility but no active local task engine uses them.
- Native task detail, comment, archive and attachment HTTP routes and their interactive admissions are removed. Canonical collaboration-backend routes remain.

## Worker cache and outbox

- `backend-worker.sqlite` persists task boards/details, memory indexes/notes, resolved settings, actor scopes, provisional aliases and a FIFO outbox. Resolved settings are scoped to the current backend/Space; relinking never applies an old Space’s archive retention.
- Reads have a 1500 ms network deadline and use durable cache on transient failure. A brief in-process unavailable window avoids repeated agent network waits; worker reconnect clears it.
- Eligible mutations persist before transmission and update cached state optimistically. Creates/comments/locations/memory writes preserve provisional IDs across restart and reconcile them to canonical IDs. Local chat links follow task ID reconciliation. Cached subtree archive/restore behavior follows batches.
- Foreground writes await only their own acknowledgment for at most 1500 ms; ordered background replay continues without holding an agent behind an entire backlog.
- Welcome and the periodic worker rescan flush queued writes in backend order, carrying the same idempotency key. Repeated queued keys replay their optimistic result; mismatched payloads fail cleanly. Keys are isolated by backend, Space and actor.
- Permanent errors and 409 conflicts retain failed rows, invalidate rejected optimistic state, mark later pending writes for that actor/Space as failed for explicit reread/retry, and surface failures. Attachments remain online operations.

## Tests and coverage

The reusable helper runs canonical backend handlers against an in-memory database, over real HTTP, with WorkerStore and disposable attachment storage. It derives the canonical schema instead of maintaining a test task engine. Obsolete local task CRUD/query/storage assertions were consolidated into canonical backend/tool tests; scheduler/runtime tests use explicit prompt fixtures without creating tasks. FakeEngine supports unlinked projects and backend task responses.

Implementation is complete; the full daemon gate remains red on deferred integration work and unrelated filesystem cancellation failures after the task-related failures were repaired and rechecked. The coordinator explicitly deferred the two `backend-route-drift.test.ts` assertions for six removed native task operation entries to Stage 4 (`CLO-902`); this stage leaves protocol files untouched.

## Deferred integration findings

The coordinator explicitly assigned the following to Stage 5 (`CLO-903`):

- `interactive-execution-diagnostics.test.ts`: a held `/v1/projects/info` request blocks `getGitHubRepositoryAccess`; the metadata/source-control isolation case fails alone with exit 1. Its transport/routing source is unchanged by this stage.
- `packages/system-skills/skills/orchestrate/SKILL.md`: remove retired agent task-start guidance and teach task claim/release.
- `packages/system-skills/scripts/validate.ts`: remove task start, include task claim/release and worktree name/move. The three current skill-vocabulary invariant failures remain visible rather than suppressed.

Two additional unrelated `fs-search.test.ts` cancellation cases fail alone (exit 1): one partial AbortSignal fixture lacks `throwIfAborted` in `files/list.ts:56`; the other propagates the aborted `git ls-files` child process. These files are unchanged by this stage and remain for coordinator triage.

The coordinator also updated the protocol delegation catalog to include task claim/release and worktree move. Memory tools intentionally remain controlled by the global Memory setting and memoryRoleOf, rather than per-role DelegationToolDeny; thread assertions follow that settled contract. These protocol changes were made by the coordinator, not this stage.

## Changed daemon files

- `apps/daemon/src/backend/client.ts`
- `apps/daemon/src/backend/taskStart.ts`
- `apps/daemon/src/backend/worker/cache.ts`
- `apps/daemon/src/backend/worker/memory.ts`
- `apps/daemon/src/backend/worker/settings.ts`
- `apps/daemon/src/backend/worker/store.ts`
- `apps/daemon/src/backend/worker/worker.ts`
- `apps/daemon/src/commands/chat.ts`
- `apps/daemon/src/commands/context.ts`
- `apps/daemon/src/commands/index.ts`
- `apps/daemon/src/commands/task.ts` (deleted)
- `apps/daemon/src/daemon.ts`
- `apps/daemon/src/db/chats.ts`
- `apps/daemon/src/db/projects.ts`
- `apps/daemon/src/db/runs.ts`
- `apps/daemon/src/db/taskComments.ts` (deleted)
- `apps/daemon/src/db/taskLabels.ts` (deleted)
- `apps/daemon/src/db/taskLocations.ts` (deleted)
- `apps/daemon/src/db/tasks.ts` (deleted)
- `apps/daemon/src/domain/projects.ts`
- `apps/daemon/src/domain/snapshots.ts`
- `apps/daemon/src/domain/taskArchive.ts` (deleted)
- `apps/daemon/src/domain/taskAttachmentPaths.ts` (deleted)
- `apps/daemon/src/domain/taskAttachments.ts` (deleted)
- `apps/daemon/src/domain/taskComments.ts` (deleted)
- `apps/daemon/src/domain/taskLabels.ts` (deleted)
- `apps/daemon/src/domain/taskLocationState.ts` (deleted)
- `apps/daemon/src/domain/taskLocations.ts` (deleted)
- `apps/daemon/src/domain/taskQuery.ts` (deleted)
- `apps/daemon/src/domain/taskTree.ts` (deleted)
- `apps/daemon/src/domain/tasks.ts` (deleted)
- `apps/daemon/src/domain/workflowRuns.ts`
- `apps/daemon/src/engine/fake.ts`
- `apps/daemon/src/http/interactive-socket.ts`
- `apps/daemon/src/http/routes.ts`
- `apps/daemon/src/runs/autopilot.ts`
- `apps/daemon/src/runs/backend-task-tools.ts`
- `apps/daemon/src/runs/chat-tools.ts`
- `apps/daemon/src/runs/messages.ts`
- `apps/daemon/src/runs/prTriage.ts`
- `apps/daemon/src/runs/queue.ts`
- `apps/daemon/src/runs/service.ts`
- `apps/daemon/src/runs/task-tools.ts` (deleted)
- `apps/daemon/src/runs/thread-tools.ts`
- `apps/daemon/src/runs/threads.ts`
- `apps/daemon/src/runs/tools.ts`
- `apps/daemon/test/acp-runtime.test.ts`
- `apps/daemon/test/activity.test.ts`
- `apps/daemon/test/actor-isolation.test.ts`
- `apps/daemon/test/archive-retention.test.ts`
- `apps/daemon/test/autopilot.test.ts`
- `apps/daemon/test/backend-daemon-tunnel.test.ts`
- `apps/daemon/test/backend-tasks.test.ts`
- `apps/daemon/test/backend-workspace-actions.test.ts`
- `apps/daemon/test/browser-history.test.ts`
- `apps/daemon/test/chat-archive.test.ts`
- `apps/daemon/test/chat-delete.test.ts`
- `apps/daemon/test/chat-model.test.ts`
- `apps/daemon/test/chat-pull-requests.test.ts`
- `apps/daemon/test/chat-title-generator.test.ts`
- `apps/daemon/test/chat-title.test.ts`
- `apps/daemon/test/cli.test.ts`
- `apps/daemon/test/commands.test.ts`
- `apps/daemon/test/edit.test.ts`
- `apps/daemon/test/fake-engine.test.ts`
- `apps/daemon/test/fork.test.ts`
- `apps/daemon/test/git-request-abort.test.ts`
- `apps/daemon/test/git-switch.test.ts`
- `apps/daemon/test/helpers.ts`
- `apps/daemon/test/http.test.ts`
- `apps/daemon/test/interactive-session.test.ts`
- `apps/daemon/test/interactive-socket.test.ts`
- `apps/daemon/test/limits.test.ts`
- `apps/daemon/test/native.test.ts`
- `apps/daemon/test/orchestration.test.ts`
- `apps/daemon/test/power.test.ts`
- `apps/daemon/test/processes.test.ts`
- `apps/daemon/test/projects.test.ts`
- `apps/daemon/test/queue.test.ts`
- `apps/daemon/test/races.test.ts`
- `apps/daemon/test/runs.test.ts`
- `apps/daemon/test/skills-vocabulary.test.ts`
- `apps/daemon/test/storage.test.ts`
- `apps/daemon/test/task-archive.test.ts`
- `apps/daemon/test/task-attachments.test.ts`
- `apps/daemon/test/task-backend.ts`
- `apps/daemon/test/task-comments.test.ts`
- `apps/daemon/test/task-hierarchy.test.ts`
- `apps/daemon/test/task-labels.test.ts`
- `apps/daemon/test/task-location-state.test.ts`
- `apps/daemon/test/task-locations-storage.test.ts`
- `apps/daemon/test/task-locations.test.ts`
- `apps/daemon/test/task-priority-estimate.test.ts`
- `apps/daemon/test/task-reference-paths.test.ts`
- `apps/daemon/test/task-references.test.ts`
- `apps/daemon/test/task-tools-attachments.test.ts`
- `apps/daemon/test/taskQuery.test.ts`
- `apps/daemon/test/threads.test.ts`
- `apps/daemon/test/tools.test.ts`
- `apps/daemon/test/worker-cache-outbox.test.ts`
- `apps/daemon/test/workflow-workers.test.ts`

## Verification evidence

Base revision: `80f5852c48f48f52dcfb6f59d03c769f6fb3f10c`

SHA-256 of the ordered changed-file manifest and contents (deleted files represented by DELETED): `d7f1a1acc219bc25c4d27a409b1669a65df44068a68e84222dbe38e37afb8ef8`

Environment: macOS, Bun 1.4.4. All commands run from `apps/daemon`. All implementation and test changes are uncommitted.

- `bun test --timeout 20000`: exit 1; 5,823 passed, 104 skipped, 33 failed across 288 files, 1,860.40 seconds (`/tmp/clo901-full-tests-final.log`). This broad run found remaining fixtures while it was executing; the repaired cases were rechecked below instead of repeating a 31-minute run.
- Combined regression selection across browser history, chat deletion, interactive routes, backend tasks/tunnels, threads, retention, fork, and Autopilot: exit 0, 25 passed across 11 files (`/tmp/clo901-reconciled-regressions.log`).
- Persistent worker cache/outbox: exit 0, 14 passed; includes bounded foreground acknowledgment behind a slow FIFO backlog (worker agent evidence).
- Native workspace action parity/refusal case: exit 0, 1 passed (worker agent evidence); native task errors remain identical and idempotent across direct/tunneled commands.
- Thread migration: full file 122 passed and 2 failed, then both repaired fixture/assertion cases passed with exit 0; the combined regression selection also passed (`/tmp/clo901-threads-opt-in.log`).
- Shutdown regression: exit 0, 86 passed (`/tmp/clo901-lifecycle-fixed.log`).
- Browser capture migration: exit 0, 21 passed; chat deletion: exit 0, 15 passed; chat archive: exit 0, 7 passed (worker evidence).
- Canonical task test/helper migration: exit 0, 31 passed including reference/path utilities; in-memory helper variant separately passed 22 task cases (worker evidence).
- `bun run lint`: exit 0, 789 files checked (`/tmp/clo901-lint-delivery.log`).
- `bun run typecheck`: exit 0 (`/tmp/clo901-types-delivery.log`).
- `git diff --check -- apps/daemon/src apps/daemon/test`: exit 0.

After scoped repairs/rechecks, remaining reproducible gaps are two Stage 4 protocol-route drift assertions, three Stage 5 skill docs/validator invariants, one Stage 5 transport-lane invariant, and two unrelated filesystem cancellation tests. The 200-commit PR fixture timed out at 20 seconds in the broad run but passed unchanged in isolation in 12.45 seconds (exit 0, `/tmp/clo901-pr200-focused.log`). No passing full-suite claim is made.

An earlier full run was interrupted with exit 130 after a malformed test shutdown stub left a worker timer alive and caused cascading database errors. The stub and shutdown lifecycle are fixed; the completed broad run above supersedes that attempt.

Dormant historical task-attachment accessors in `attachments/service.ts` remain outside this stage’s owned paths; removed native task routes/tools cannot reach them. The unused `domain/taskLocationState.ts` was removed after confirming no callers; pure `domain/taskReferences.ts` remains for prompt reference formatting.

Protected backend-test exceptions were limited to `backend-tasks.test.ts` (removed handler import/refusal expectation), `backend-daemon-tunnel.test.ts` (large native response fixture uses stream items instead of local task snapshots), and `backend-workspace-actions.test.ts` (native task mutations now assert cached unavailable refusals). Canonical backend task rules were not weakened.
