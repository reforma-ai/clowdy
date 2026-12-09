# CLO-713 research: task attachments

Short findings. The contracts are in `plan.md`.

## What exists

- **Chat attachments.** `apps/daemon/src/attachments/service.ts` (`AttachmentsService`): `upload` (line 592) streams the raw body to `<dataDir>/attachments/<att_id>/<name>` (folder 0700, file 0600); `pathOf` (144); `claim` (745), `markSent` (778), `release` (795), `discard` (800), `copyInto` (824, copy-on-write clone for forks), `removeOfChat` (866), `removeOfProject` (879), `sweep` (902: unsent rows older than 24 h and folders with no row). `remove` (724) refuses sent files.
- **Names and media types.** `attachments/names.ts` (`safeFileName`, `servedMediaType`, `contentDisposition`). `attachments/message.ts` builds the `Attached files:` text the agent reads.
- **Table.** `db/attachments.ts`; migration 4 (`db/migrations.ts:194`) plus `chat_id`, `run_id`, `annotation_draft_id` (migration 52-ish, line 878). Rows carry `chat_id`/`run_id`; `chat_id IS NULL` means unsent.
- **Protocol.** `Attachment { id, name, mediaType, size }` (`packages/protocol/src/domain.ts:868`), used by messages (`domain.ts:484`, `:897`). Routes are documented in `packages/protocol/src/api.ts:144-160` and `:248-250`; limits `MAX_ATTACHMENT_BYTES` 25 MB, `MAX_ATTACHMENTS_PER_MESSAGE` 10 (`api.ts:416-418`).
- **HTTP.** `http/routes.ts:1443-1480`: `POST /v1/projects/:id/attachments?name=` (raw body, `maxBody` set), `GET`/`DELETE` by id. GET sends `nosniff`, `sandbox` CSP and inline `content-disposition`.
- **Retention.** No task-level retention. `retention.ts` sweeps archived chats only. `chat.delete` drops its sent files (`deleteAttachmentsOfChat`, `db/attachments.ts:82`) and their folders after commit.
- **Task model.** `Task` in `domain.ts:604`, `TaskReference` (`:531`: `folderId` + `path`, stored as JSON in `tasks.refs`), `TaskComment` (`:644`), `TaskLocation` (`:593`). Comments are the closest pattern: their own table (`db/taskComments.ts`, migration around line 442), `domain/taskComments.ts` with `store.tx` + `store.emit(projectId, {type:'task.comment.upserted'})`, commands `task.comment.add|edit|delete` (`commands/task.ts`), and `TaskDetail` (`api.ts:455`) carries `task`, `chatIds`, `runIds`, `artifacts`, `locationStates`. Events: `packages/protocol/src/events.ts:50-59`.
- **Delete.** `domain/tasks.ts:413` `deleteTask` runs in `store.tx`; the DB cascades comments, locations and labels. Nothing touches folders, so task files would leak unless `deleteTask` calls the attachment service (new).
- **Archive.** `domain/taskArchive.ts`: archive and restore only set `archivedAt` and `closedAt`; nothing is deleted. Attachments can stay the same.
- **Commands and guard.** `commands/task.ts`: `guarded()` refuses task writes for a project linked to a backend (`backendLinkOf`), so Space tasks can't take local commands.
- **CLI and MCP share definitions.** `runs/task-tools.ts` defines `task_*` tools with `defineTool(name, description, zod schema, run, { cli: { positional } })` (`tool-kit.ts:42`). The CLI (`cli/clowdy.ts`) lists them from `/cli/tools` and calls `/cli/call` with JSON; `clowdy task get` is `task_get`. There is no multipart path, so the CLI sends paths, not bytes. The daemon reads the file. The CLI and the agent share a machine with the daemon (agents run where the daemon runs), so paths are local.
- **Chat file reuse.** An agent can name a chat file's path. A file under `<dataDir>/attachments/att_…/` with a row is the same bytes as the chat's file, so it can be linked, not copied.
- **Backend Spaces.** `backend/README.md:42`: the daemon has no Linear sync code, and linked Spaces have no `external` field, so sync is unavailable. `backend/chats.ts:68` and `BACKEND_CHAT_ATTACHMENT_BYTES` (40 KB inline) route chat files to machines; nothing similar exists for tasks. `source.supports(...)` as named in the task does not exist in this tree; the capability is not in the code I read.
- **Linear.** The daemon has no Linear client. I did not check Linear's public API in this session (no web lookup). From memory, Linear's GraphQL has upload and attachment mutations, but that is unverified and would need backend work.

## Reuse points

1. `AttachmentsService` (storage, names, media types, safe download headers, folders, sweep, `copyInto`).
2. The `attachments` table: add `task_id` (one migration) rather than a second store.
3. The comment pattern for commands, events and `TaskDetail`.
4. `defineTool` with `cli: {}` for the CLI and MCP in one place.

## Risks

- **Double ownership.** A chat file linked to a task has two owners. `deleteAttachmentsOfChat` and `sweep` must respect `task_id`, or chat delete wipes a task's file and the sweep removes it after 24 h.
- **Path reads from the CLI.** A `clowdy task attach <path>` lets an agent copy any readable file into a task. Local-only today; a Space mirror could push it further. Limit: regular file, ≤ 25 MB, and log it on the task.
- **Undo.** Removing a task file deletes bytes in the same way as a chat file. The plan keeps removed files as unsent for 24 h so undo can re-link them.
- **Renderer open.** Opening a non-image with the system app needs a local file. A remote daemon has no local path; the renderer must download to a temp file via main.
- **Space tasks.** Local writes are refused for backend-linked projects; keep that refusal for attachments until a backend contract exists.
- **Unverified.** Windows file-handling, and the Lightbox API at `packages/components` (not read in this pass).
