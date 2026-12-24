# Unified Task Timeline & Comment Redesign

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Replace separate Activity and Comments on task detail with a unified GitHub-style oldest-first timeline backed by real edit event tracking, left-aligned comment bubble cards with uniform author headers, clickable provider-icon chat links for agent comments, and a stable-height comment composer.

**Approach:** Define `TaskEvent` and `BackendTaskEvent` in `@clowdy/protocol` (Stage 1), implement durable `task_events` recording and attribution in both the local daemon and collaboration backend (Stages 2 and 3 in parallel), and build the unified timeline UI, bubble cards, chat author resolution, and composer fix in `packages/app` + `packages/i18n` (Stage 4 in parallel after Stage 1).

**Feature task:** `CLO-910`
**Research and specs:**
- `.briefback/task-timeline/research/index.md`
- `.briefback/task-timeline/research/daemon-events.md`
- `.briefback/task-timeline/research/app-timeline.md`

**Decisions**

- Replace separate `Activity` and `Comments` with a unified GitHub-style oldest-first timeline (oldest logs at top, newest + composer at bottom) with real edit event tracking (`task_events`) recording who made each edit.
- Render comments as left-aligned bubble cards in the timeline with a uniform author header (same structure for human members and agent/thread chats).
- Fix the `Write a comment` composer height jump on focus (`CommentEditor.module.css`).
- Resolve agent comments/events to their real chat title, provider icon (`AgentMark`), and click-to-open chat action (`chatOfRun` -> `openChat` locally; `BackendActor.chatId` -> `localChatOf`/`remoteChatOf` in Spaces).

**Assumptions**

- Historical tasks without `task_events` rows synthesize their initial `created` event from `task.createdBy` and `task.createdAt`.
- Adding a new column or table in backend requires updating SQLite `SCHEMA_VERSION`, PostgreSQL `clowdy_postgres_schema`, `INSERTION_ORDER_TABLES`, and `postgres/sqliteSchema.ts` compatibility.

**Reuse:** `AgentMark` (`packages/app/src/features/agents/AgentMark.tsx`), `AgentAvatar` (`packages/app/src/stream/AgentAvatar.tsx`), `ThreadCards` / `UserBubble` squircle styling (`packages/app/src/stream/ThreadCards.tsx`, `UserBubble.module.css`), `localChatResolver` & `taskChatActivityRows` (`packages/app/src/features/backends/taskChatActivity.ts`), `chatOfRun` (`packages/app/src/features/tasks/taskChats.ts`).

## Out of scope

- Backfilling per-field edit attribution for historical edits that occurred before `task_events` existed.
- Editing or deleting system activity/event log rows.
- Switching comment cards to a left/right messenger split.

## Stage 1 — Protocol contract for task timeline events

**Depends on:** None.
**Stage task:** `CLO-911`
**Assignment:** Coordinating chat (direct).

**This stage:** Define the shared protocol types (`TaskEventField`, `TaskEventKind`, `TaskEvent`, `BackendTaskEvent`), expose `events?: TaskEvent[]` on `TaskDetail` and `events?: BackendTaskEvent[]` on `BackendTaskDetail`, and add `task.event.added` to `DaemonEvent` so local and backend task details carry attributed chronological edit events.

- [x] Complete
  - [x] Add `TaskEventField`, `TaskEventKind`, `TaskEvent` in `packages/protocol/src/domain.ts`
  - [x] Add `events?: TaskEvent[]` on `TaskDetail` in `packages/protocol/src/api.ts`
  - [x] Add `BackendTaskEvent` and `BackendTaskDetail.events` in `packages/protocol/src/backend.ts`
  - [x] Add `task.event.added` to `DaemonEvent` in `packages/protocol/src/events.ts`
  - [x] Pass `packages/protocol` typecheck and tests

**Read**

- `packages/protocol/src/domain.ts`, `api.ts`, `backend.ts`, `events.ts`

**Files**

- `packages/protocol/src/domain.ts`, `api.ts`, `backend.ts`, `events.ts`

**Done when:** `@clowdy/protocol` exports `TaskEvent`, `BackendTaskEvent`, `TaskEventField`, `TaskEventKind`, `TaskDetail.events`, `BackendTaskDetail.events`, and `task.event.added`, and `packages/protocol` typecheck + tests pass.
**Verify:** `cd packages/protocol && bun run typecheck && bun run test`
**Evidence:** Passed (`tsc --noEmit` exit 0; 15 test files, 505 tests passed; Biome check passed). Committed in `7accf33c7`.

## Stage 2 — Local daemon `task_events` table and attribution

**Depends on:** Stage 1 (`CLO-911`).
**Stage task:** `CLO-912`
**Assignment:** Delegated `code` thread (`--role code`).

**This stage:** Add the `task_events` SQLite table and migration in the local daemon, thread `actor` (`{ kind: 'user' }` or `{ kind: 'run', runId }`) into `createTask`, `updateTask`, `archiveTasks`, and `restoreTasks`, record one event per changed field (emitting nothing on no-op), emit `task.event.added`, and return chronological `events` on `getTaskDetail`.

- [x] Complete
  - [x] Add `task_events` migration and `db/taskEvents.ts` helpers
  - [x] Thread `actor` from `commands/task.ts` and `runs/task-tools.ts` into domain task mutations
  - [x] Record `created`, per-field `edited`, `archived`, and `restored` events atomically (no-ops emit nothing)
  - [x] Return chronological `events` from `getTaskDetail` and emit `task.event.added`
  - [x] Add tests covering local migration, attribution, no-op filtering, archive/restore, and detail read

**Read**

- `.briefback/task-timeline/research/daemon-events.md`
- `apps/daemon/src/db/migrations.ts`, `apps/daemon/src/db/tasks.ts`, `apps/daemon/src/domain/tasks.ts`, `apps/daemon/src/domain/taskArchive.ts`, `apps/daemon/src/commands/task.ts`, `apps/daemon/src/runs/task-tools.ts`

**Files**

- `apps/daemon/src/db/migrations.ts`, `apps/daemon/src/db/taskEvents.ts`, `apps/daemon/src/domain/tasks.ts`, `apps/daemon/src/domain/taskArchive.ts`, `apps/daemon/src/domain/taskLabels.ts`, `apps/daemon/src/domain/snapshots.ts`, `apps/daemon/src/commands/task.ts`, `apps/daemon/src/runs/task-tools.ts`

**Done when:** Local task mutations persist attributed `task_events` in SQLite, no-ops emit no events, `getTaskDetail` returns chronological `events`, and daemon typecheck + task/db tests pass.
**Verify:** `cd apps/daemon && bun run typecheck && bun test test/task*.test.ts test/db*.test.ts --timeout 20000`
**Evidence:** Passed (121 tests + 10 extended event tests exit 0, daemon typecheck exit 0, Biome check on 13 files exit 0, independent review passed). Ready for integrated commit.

## Stage 3 — Backend `task_events` schema, migrations, and attribution

**Depends on:** Stage 1 (`CLO-911`).
**Stage task:** `CLO-913`
**Assignment:** Delegated `code` thread (`cht_01MAMGVRS57F0KEPTFRG8EPB9C`).

**This stage:** Add `task_events` across backend SQLite (`SCHEMA_VERSION` 38), PostgreSQL (`clowdy_postgres_schema` 38, `INSERTION_ORDER_TABLES`, `importSqlite` compatibility), record attributed `created`, per-field `edited` (diffing before write so no-ops emit nothing), `archived`, and `restored` events in backend mutations, and return chronological `events` in `BackendTaskDetail`.

- [x] Complete
  - [x] Add `task_events` to `taskSchema.ts`, `sqlite.ts` (v38), `postgres/schema.ts` (v38 + `INSERTION_ORDER_TABLES`), and `postgres/sqliteSchema.ts` / `importSqlite.ts`
  - [x] Record attributed events in `backend/tasks/mutations.ts`, `archive.ts`, `import.ts`, `labels.ts` (no-ops emit nothing)
  - [x] Return chronological `events` on `BackendTaskDetail` in `backend/tasks/board.ts`
  - [x] Add tests covering SQLite upgrade/fresh schema, PostgreSQL schema/import, attribution, no-ops, and detail output

**Read**

- `.briefback/task-timeline/research/daemon-events.md`
- `apps/daemon/src/backend/taskSchema.ts`, `sqlite.ts`, `postgres/schema.ts`, `postgres/sqliteSchema.ts`, `postgres/importSqlite.ts`, `tasks/mutations.ts`, `tasks/archive.ts`, `tasks/board.ts`

**Files**

- `apps/daemon/src/backend/taskSchema.ts`, `sqlite.ts`, `postgres/schema.ts`, `postgres/sqliteSchema.ts`, `postgres/importSqlite.ts`, `tasks/events.ts` (create), `tasks/mutations.ts`, `tasks/archive.ts`, `tasks/board.ts`, `tasks/import.ts`

**Done when:** Backend SQLite and PostgreSQL schemas/upgrades, SQLite-to-PostgreSQL import, backend task mutation event recording, and `BackendTaskDetail.events` are implemented and verified by daemon typecheck + backend tests.
**Verify:** `cd apps/daemon && bun run typecheck && bun test test/backend*.test.ts --timeout 20000`
**Evidence:** Pending.

## Stage 4 — App unified timeline, comment bubbles, chat author links, and composer fix

**Depends on:** Stage 1 (`CLO-911`).
**Stage task:** `CLO-914`
**Assignment:** Delegated `code` thread (`cht_01MAMGVRSYHMTPDY18Y3DEG1MQ`).

**This stage:** Fix the `Write a comment` focus height jump, keep `chatId`/`runId` attribution for backend actors and resolve `chatOfRun` locally so agent comments/events render their provider mark (`AgentMark`), chat title, and click-to-open chat link, and replace separate `Activity` + `Comments` in `DetailPanel` and `ArchivedPanel` with a unified GitHub-style oldest-first timeline featuring left-aligned comment bubble cards with uniform author headers.

- [x] Complete
  - [x] Remove `min-height: 6rem` / padding jump on `:focus-within` in `CommentEditor.module.css`
  - [x] Resolve local (`chatOfRun` -> `openChat`, fallback `openRun`) and backend (`localChatOf` / `remoteChatOf` via `BackendActor.chatId`) chat identity, `AgentMark` provider icon, and click-to-open actions
  - [x] Fetch and refresh `task_events` alongside comments (`ProjectState` + `BackendTaskSource` + `useTaskEvents` + `useTaskComments` + `fixtureTransport`)
  - [x] Render unified oldest-first timeline (`CommentsSection` / `Comment` left-aligned bubble cards + compact event log rows + `CommentEditor` at bottom) in `DetailPanel` and `ArchivedPanel`, with i18n messages in `packages/i18n`
  - [x] Update and add tests across `DetailPanel`, `CommentsSection`, `ScreenArchived`, `taskView`, `taskSource`, and `ProjectState`

**Read**

- `.briefback/task-timeline/research/app-timeline.md`
- `packages/app/src/features/tasks/DetailPanel.tsx`, `ArchivedPanel.tsx`, `CommentsSection.tsx`, `Comment.tsx`, `CommentEditor.tsx`, `CommentEditor.module.css`, `DetailSections.tsx`, `taskView.ts`, `packages/app/src/features/backends/taskSource.ts`, `taskMapping.ts`

**Files**

- `packages/app/src/features/tasks/`, `packages/app/src/features/backends/`, `packages/app/src/stores/ProjectState.ts`, `packages/app/src/daemon/`, `packages/i18n/`

**Done when:** `Write a comment` height stays stable on focus, agent comments/events display provider icon + chat title + click-to-open chat link, `Activity` and `Comments` are unified into an oldest-first timeline with left-aligned comment bubble cards, and `packages/app` typecheck + tests + Biome pass.
**Verify:** `cd packages/app && bun run typecheck && bun run test src/features/tasks/DetailPanel.test.tsx src/features/tasks/CommentsSection.test.tsx src/features/tasks/taskView.test.ts src/features/backends/taskSource.test.ts`
**Evidence:** Pending.

## Integrated verification and delivery

**Verify:** Integrated `packages/protocol`, `apps/daemon`, and `packages/app` typecheck, Biome checks on all touched files, and combined task/timeline/backend tests + independent review (`review` role).
**Evidence:** Pending.
**Delivery:** Commit verified work to `clowdy/dev`.
