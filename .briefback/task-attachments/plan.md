# CLO-713 plan: task attachments

Status: settled for implementation. Stage 1 and Stage 2 can run in parallel in separate worktrees, because the contract below is fixed. Stage 3 is small and follows Stage 1.

Decisions marked **(assumption)** are mine; the owner can overturn each one before its stage starts.

## Settled decisions

1. **One store.** Task files are rows in the existing `attachments` table, with the bytes in the existing `<dataDir>/attachments/<att_id>/<name>` folders. Migration 57 adds `task_id`. No second store. (Reuse the chat pipeline.)
2. **A file has one owner row.** A task holds its own row. A chat file (a row with `chat_id`) attached to a task gets the same row linked to it (`task_id` set), so the bytes exist once. Attaching a chat file to a second task creates a copy (`copyInto`-style clone), because one row holds one task. **(assumption)**
3. **Removing a task file is undoable for 24 h.** Removing a file that has no chat clears `task_id`, sets `created_at` to now and leaves the bytes as an unsent upload; the existing 24-hour sweep then takes them. Undo is `task.attachment.add` with the same id. A file that also belongs to a chat only loses `task_id`. **(assumption)**
4. **Limits.** 25 MB per file (`MAX_ATTACHMENT_BYTES`, reused), **50 attachments per task** (`MAX_TASK_ATTACHMENTS`, new). No total-bytes cap per task. **(assumption)**
5. **Lifetime.** Attachments survive archive and restore (archive touches nothing). Deleting a task removes its unlinked files and their folders after commit; a chat-linked file keeps its chat. Deleting a chat keeps task-linked files. Deleting a project removes everything (already true). No retention sweep for archived tasks yet; open question.
6. **CLI reads paths, not bytes.** The CLI resolves each path to absolute and sends the string list; the daemon reads the file (same machine). Accepted: a regular file (realpath; symlinks followed), ≤ 25 MB, readable. A path that is already a chat attachment's file (under `<dataDir>/attachments/att_…/` with a row) is linked, not copied. **(assumption)**
7. **App uploads go over HTTP** with the raw body, like chat files. Commands carry only ids.
8. **Space (backend-linked) tasks refuse attachments** with `invalid`: "Attachments of a space's tasks are not kept on the collaboration backend yet". Linear mapping is out of scope until the backend has a contract (Stage 3 only records the refusal and opens a follow-up task). **(assumption)**
9. **Open a non-image** by downloading to a temp file in the main process and calling `shell.openPath`; reveal uses the same temp-free path only when the daemon is local. **(assumption)**

## Contracts (fixed; both sides build against these)

### Protocol (`packages/protocol`)

`domain.ts`:
```ts
/** A file a task keeps: the bytes are the daemon's, the task is the owner of the link. */
export interface TaskAttachment {
    id: string;              // 'att_…', same id space as Attachment
    taskId: TaskId;
    name: string;            // cleaned by safeFileName
    mediaType: string;       // servedMediaType rules, as chat files
    size: number;
    createdAt: number;       // epoch ms
    createdBy: Actor;        // user for app/CLI-from-person; run for an agent
    fromChat?: boolean;      // true when a chat also holds the bytes
}
```
Not on `Task` and not in the project snapshot; comments-style.

`api.ts`:
- `TaskDetail` gets `attachments: TaskAttachment[]` (always present, `[]` when none).
- `export const MAX_TASK_ATTACHMENTS = 50;`
- Route doc lines (next to 144-160):
  - `POST /v1/tasks/:taskId/attachments?name=` → `TaskAttachment`. Raw body, `Content-Type` = media type, same rules as `POST /v1/projects/:id/attachments`. Errors: `invalid` (no name, empty body, count over `MAX_TASK_ATTACHMENTS`, a Space task), `not_found` (task), `too_large` (413).
  - `GET /v1/tasks/:taskId/attachments/:attachmentId` → bytes, same headers as the chat download (`servedMediaType`, `nosniff`, `sandbox`, `contentDisposition`). `not_found` for another task's file.
- `apiPaths`: `taskAttachments(taskId)`, `taskAttachment(taskId, attachmentId)`.

`commands.ts`:
- `task.attachment.add { taskId, attachmentId }` → `{ attachment: TaskAttachment }`. `attachmentId` is any unsent upload of the task's project or a chat file of it. Already on this task → returns it unchanged. Another task owns a linked row → copy. Refusals: `not_found` (unknown, other project, bytes gone), `invalid` (count), `conflict` (annotation draft file).
- `task.attachment.remove { taskId, attachmentId }` → `{ taskId, attachmentId }`. Semantics in decision 3.
- Both go through the same task guard as comments (refused for backend-linked projects).

`events.ts` (next to `task.comment.*`, lines 57-59):
- `{ type: 'task.attachment.upserted'; attachment: TaskAttachment }`
- `{ type: 'task.attachment.deleted'; taskId: TaskId; attachmentId: string }`
- Emitted with `store.emit(task.projectId, …)` in the same transaction as the change.

### Daemon (`apps/daemon`)

- **Migration 57** (`db/migrations.ts`, after version 56): `ALTER TABLE attachments ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL; CREATE INDEX attachments_task ON attachments(task_id) WHERE task_id IS NOT NULL;`
- `db/attachments.ts`: `AttachmentRecord` gains `taskId?`; `toRecord`/`insertAttachment` map it; `deleteAttachmentsOfChat` deletes only rows with `task_id IS NULL` and clears `chat_id`/`run_id` on the rest (their folders are not returned); `unsentAttachmentIdsBefore` adds `AND task_id IS NULL`; new `listTaskAttachments(db, taskId)`, `setAttachmentTask(db, id, taskId | null, now?)`.
- `attachments/service.ts`:
  - `upload(project, upload, annotationDraftId?, pinId?, taskId?)`: with `taskId`, the row is inserted with `task_id` (and `chat_id` NULL). The sweep skips it.
  - `linkToTask(projectId, taskId, attachmentId)`: adopt or copy (decision 2).
  - `unlinkFromTask(taskId, attachmentId, now)`: decision 3.
  - `removeOfTask(taskId)`: unlinked rows deleted plus folders after commit; linked rows cleared of `task_id`.
  - Existing `remove` refuses files with a chat; a task file with no chat is removable through the task path only.
- `domain/taskAttachments.ts` (new): `attachFromPath(store, attachments, task, absolutePaths[], actor)` (reads, validates, uploads each path with a stream, or links a chat file); `addTaskAttachment`, `removeTaskAttachment`, `listTaskAttachments`, all in `store.tx`. The Space guard comes from `commands/task.ts` `guarded()`.
- `domain/tasks.ts` `deleteTask`: calls `attachments.removeOfTask(taskId)` inside the tx (folders after commit).
- `commands/task.ts`: handlers for `task.attachment.add|remove`.
- `http/routes.ts`: the two routes above; the upload route passes `taskId`; GET serves like chat files.
- `domain/snapshots.ts` `taskDetail`: fills `attachments`.
- `runs/task-tools.ts` (tool definitions; the CLI is generated from them, `cli: {}`):
  - `task_attach { taskId, paths: string[] (absolute) }` → `{ attachments: TaskAttachment-with-path[] }`, `cli: { positional: ['taskId', 'paths'] }`.
  - `task_detach { taskId, attachment: string }` where `attachment` is the id or the exact name; ambiguous name → `invalid`.
  - `task_create` and `task_update` gain `attach?: string[]` (paths), added after the task is written.
  - `task_get` gains `attachments: [{ id, name, mediaType, size, path, fromChat? }]`, where `path` is `pathOf(record)`.

### CLI syntax and output

```
clowdy task attach CLO-713 /abs/shot.png ./spec.pdf
  → Attached shot.png (image/png, 214 KB) as att_…
    Attached spec.pdf (application/pdf, 3 KB) as att_…
  --json: {"ok":true,"result":{"attachments":[{"id":"att_…","name":"shot.png","mediaType":"image/png","size":219034,"path":"/…/att_…/shot.png","fromChat":false}]}}

clowdy task detach CLO-713 shot.png        # id or exact name
  → Detached shot.png from CLO-713

clowdy task create "…" --attach ./shot.png
clowdy task update CLO-713 --attach ./shot.png
clowdy task get CLO-713
  → (after the references block)
    Attachments (2)
      att_…  shot.png   image/png  214 KB  /…/att_…/shot.png
      att_…  spec.pdf   application/pdf  3 KB  /…/att_…/spec.pdf
```
Sizes use the same `512 B`, `3 KB`, `1.5 MB` formatting as the chat message text. The text output is written in the same shape by the generated CLI from `task_attach`; if the generator cannot make the `Attached …` line, the tool text does it.

### Storage and retention (summary)

| Event | Row | Bytes |
| --- | --- | --- |
| Upload to a task | `task_id`, no chat | folder under `attachments/` |
| Chat file linked | `task_id` + `chat_id` | shared with chat |
| Task removal of unlinked file | `task_id` NULL, `created_at` now (unsent) | kept 24 h (undo), then swept |
| Task deleted | unlinked rows deleted; linked rows lose `task_id` | unlinked folders removed after commit |
| Chat deleted | linked rows keep `task_id`, lose `chat_id` | kept |
| Archive / restore | no change | no change |
| Project deleted | all rows deleted (existing) | removed (existing) |

### Renderer (for Stage 2)

- `TaskDetail.attachments` on open; `task.attachment.upserted|deleted` events update the panel (match by `attachment.id` and `taskId`).
- Upload: `fetch(POST /v1/tasks/:id/attachments?name=…, body=file, content-type=file.type)`; drops and paste use the same call.
- Preview: images through the shared Lightbox; the bytes are fetched with the bearer token and shown as an object URL (as chat files are).
- Open (non-image): main-process IPC downloads to a temp file and calls `shell.openPath`. Reveal: `shell.showItemInFolder` when the daemon path is local.
- Remove: `task.attachment.remove`; the undo entry in `taskUndo.ts` calls `task.attachment.add` with the same id.
- Limits surfaced from the server error text.

## Stages

Each stage names its owned files. Files not listed are not touched by that stage.

### Stage 1A: protocol, daemon store, commands, routes

- Depends on: nothing.
- Owns: `packages/protocol/src/{domain,api,commands,events}.ts`, `apps/daemon/src/db/{migrations,attachments}.ts`, `apps/daemon/src/attachments/service.ts`, `apps/daemon/src/domain/{taskAttachments (new),tasks,snapshots}.ts`, `apps/daemon/src/commands/task.ts`, `apps/daemon/src/http/routes.ts`, `apps/daemon/test/task-attachments.test.ts` (new).
- Work: everything in the Daemon and Protocol sections except the tool definitions.
- Check: `cd apps/daemon && bun test test/task-attachments.test.ts --timeout 20000` (upload, link, copy on second task, unlink undo within 24 h, sweep skips task rows, chat delete keeps linked rows, task delete removes unlinked folders, GET headers, Space refusal); `cd packages/protocol && bun run test`; `bun run typecheck` and `bun run lint` in both packages.

### Stage 1B: CLI and MCP

- Depends on: the protocol types and the `task.attachment.*` and route contracts from 1A. It can start before 1A merges by coding against the names; it integrates after 1A's commit.
- Owns: `apps/daemon/src/runs/task-tools.ts`, `apps/daemon/src/domain/taskAttachmentPaths.ts` (new: `attachFromPath`, which reads the paths and calls 1A's `addTaskAttachment`/`linkToTask`), `apps/daemon/test/task-tools-attachments.test.ts` (new), `apps/daemon/src/cli/clowdy.ts` only if the generator needs a hint.
- Work: `task_attach`, `task_detach`, `attach` on `task_create`/`task_update`, `attachments` on `task_get`, path validation, the text output above.
- Check: `bun test test/task-tools-attachments.test.ts --timeout 20000`; a real CLI run against a local daemon: `clowdy task attach <key> <png>` then `clowdy task get <key>` then `clowdy task detach`; an agent-run check that a chat screenshot (`att_…`) attaches without a second copy (`ls` the folder count).

### Stage 2: renderer task panel

- Depends on: the contract (HTTP, events, `TaskDetail.attachments`). Not on 1A's code; it can use a fixture until 1A merges.
- Owns: `apps/desktop/src/renderer/features/tasks/` new `TaskAttachments.tsx` plus its styles, and edits to the panel file that mounts it, after the other agent's changes are merged; `apps/desktop/src/renderer/…/taskUndo.ts`; main-process IPC for open and reveal (file to be located in `apps/desktop/src/main`).
- Work: Attachments list near the top of the body (row, thumbnail or icon, name, size; open, download, reveal, remove with undo), Attach control (paperclip, Cmd+Shift+U), drop and paste onto the panel, upload progress through `toast.progress` only when the upload is long. Image dropped into the description may also become an attachment (optional, not required by this stage).
- Check: `bun run typecheck` and `bun run lint` in `apps/desktop`; a focused test for the undo entry if the package has a Vitest setup; a direct check in `./clowdy dev` after the other agent's panel changes are merged (upload, list, open, remove, undo, reload). Shared list rows use `@clowdy/components/List` as AGENTS.md requires.

### Stage 3: backend Spaces

- Depends on: Stage 1A (the guard is there).
- Owns: `apps/daemon/src/backend/tasks.ts` (only the refusal path if it has its own task writes), `apps/daemon/src/commands/task.ts` guard message.
- Work: confirm every attachment route and command refuses a backend-linked task with the one message; record in `backend/README.md` that Linear attachments are not mapped; open a follow-up task for the Linear mapping (needs the backend contract and Linear's API, not checked here).
- Check: a focused test that each route and command refuses a linked project's task (`bun test` on the new test file).

## Dependencies and merge order

```
1A ──┬──> 1B (integrates after 1A commit)
     └──> 3
2 (fixture until 1A merged; panel changes after the other agent's merge)
```
Merge 1A first, then 1B and 3, then 2. Run the full suite once after the features are merged into `next`, as AGENTS.md says.

## Open questions for the owner

1. Are the limits right (25 MB per file, 50 per task)?
2. Should removed task files really stay 24 h as unsent, or be deleted at once (undo then gone)?
3. Should archived tasks have a retention period like archived chats?
4. Should a chat file attached to a task copy when a second task takes it (decision 2), or may one file belong to several tasks?
5. For Spaces: refuse for now (decision 8), or design a backend route? (Needs the backend contract and a check of Linear's attachment API.)
6. Must the desktop app open files when it talks to a remote daemon? (Decision 9 assumes a local daemon.)
