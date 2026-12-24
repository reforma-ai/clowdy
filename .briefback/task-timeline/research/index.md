# Task timeline & comments: research index

**Question:** How do task edits, activity, comments, agent chat identity, and comment composition work across `@clowdy/protocol`, `apps/daemon` (local + collaboration backend), and `packages/app`, and what is needed to unify `Activity` + `Comments` into a GitHub-style oldest-first timeline with real edit events, left-aligned comment bubble cards, clickable provider-icon chat authors, and a fixed-height comment composer?

**Feature task:** `CLO-910`

## Summary

- **Composer height bug:** `packages/app/src/features/tasks/CommentEditor.module.css` sets `min-height: 6rem` on `.editor:focus-within > *` and bumps `--clowdy-markdown-page-padding`, causing the entire `MarkdownPlate` (footer included) to jump taller when focused.
- **Agent comment identity & linking:** Backend `BackendActor` already carries `{ kind: 'agent', machineId, ownerUserId, chatId?, runId? }` via `x-clowdy-chat` / `x-clowdy-run`, and local comments carry `{ kind: 'run', runId }`. However, `BackendTaskSource.authorLabel` ignores `chatId`, `mapActor` drops `chatId`/`runId`, `Comment.tsx` hardcodes `AgentAvatar` (`Layers` / `User`) instead of `AgentMark`, and local comments open the run in Agents (`openRun`) instead of resolving the chat (`chatOfRun` -> `openChat`).
- **Missing edit event history:** Neither local SQLite nor backend SQLite/PostgreSQL stores a durable `task_events` audit log or `updatedBy`. Existing `Activity` derives only `created`, generic `Task updated`, and local run events in memory (`taskActivity`), capped at 5 newest-first.
- **Refresh model:** Local tasks stream via `task.upserted` / `task.comment.*` SSE events (`ProjectState.applyEvent`). Backend Spaces poll `/revision` every 3s, and `applyBoard` bumps `commentsReload++` whenever Space revision changes.

## Topic pages

- [Daemon task events & protocol](.briefback/task-timeline/research/daemon-events.md) — local SQLite, backend SQLite/PostgreSQL schemas, migrations, actor plumbing, and protocol types.
- [App task timeline & comments UI](.briefback/task-timeline/research/app-timeline.md) — `DetailPanel`, `CommentsSection`, `Comment`, `CommentEditor`, `BackendTaskSource`, `SharedTaskChats`, and reusable bubble/avatar/mark styling.

## Key files

- `packages/protocol/src/domain.ts`, `api.ts`, `backend.ts`, `events.ts` — `Actor`, `BackendActor`, `TaskComment`, `TaskDetail`, `BackendTaskDetail`, `DaemonEvent`.
- `apps/daemon/src/db/migrations.ts`, `apps/daemon/src/db/tasks.ts`, `apps/daemon/src/domain/tasks.ts`, `apps/daemon/src/runs/task-tools.ts` — local SQLite storage and mutations.
- `apps/daemon/src/backend/taskSchema.ts`, `sqlite.ts`, `postgres/schema.ts`, `postgres/sqliteSchema.ts`, `postgres/importSqlite.ts`, `tasks/mutations.ts`, `tasks/archive.ts`, `tasks/board.ts` — backend SQLite + PostgreSQL storage and mutations.
- `packages/app/src/features/tasks/DetailPanel.tsx`, `CommentsSection.tsx`, `Comment.tsx`, `CommentEditor.tsx`, `CommentEditor.module.css`, `DetailSections.tsx`, `taskView.ts` — task panel UI.
- `packages/app/src/features/backends/taskSource.ts`, `taskMapping.ts` — backend Space client state and mapping.

## Verification

- Protocol: `cd packages/protocol && bun run typecheck && bun run test`
- Daemon: `cd apps/daemon && bun run typecheck` and `bun test` on local task, backend task, migration, and postgres import suites.
- App: `cd packages/app && bun run typecheck` and focused Vitest suites (`DetailPanel.test.tsx`, `CommentsSection.test.tsx`, `taskSource.test.ts`, `taskView.test.ts`), plus Biome lint on touched files.

## Limits

- Findings come from source inspection; live migrations and the full Electron UI were not run during research.
