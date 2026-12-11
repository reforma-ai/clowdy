# Stage 2 workspace operations and reads evidence

2026-12-11, macOS, Bun 1.4.4. Tested on `HEAD` `1d07eb8b8` (brief base `18fae4378` plus the parent's two desktop commits, which touch none of the files below) with the uncommitted changes listed under Changed paths. Self-reviewed only; the parent reviews independently. Nothing committed or pushed. `CLO-759` stays In progress.

The same explicit workspace service is extended: one shared finite route table in the protocol, the same session routes, the same backend ⇄ worker socket and frames, the same loopback adapter in `daemon.ts`. No new transport, no generic forwarding, no new header.

## Changed paths

- `packages/protocol/src/backendWorkspace.ts`: route policy rewritten as a finite table (old rows unchanged in meaning), new operations, JSON body schemas, negotiation helpers, per-operation deadlines
- `packages/protocol/src/backendWorkspace.test.ts`: new cases (139 tests in the file)
- `apps/daemon/src/backend/workspace/sessions.ts`: negotiated operations per worker, JSON body read and check, per-operation deadline and idle limit
- `apps/daemon/src/backend/workspace/wire.ts`: `readCapped`
- `apps/daemon/src/backend/worker/workspace.ts`: negotiation, second JSON check, canonical body, per-operation deadline
- `apps/daemon/src/backend/server.ts`: sessions take POST; the JSON file operation bodies are exempt from the 256 KiB listener precheck (the session caps them at 1 MiB)
- `apps/daemon/src/backend/README.md`: workspace session paragraph
- `apps/daemon/test/backend-workspace-fixture.ts` (new): the disposable backend + enrolled native daemon fixture, moved out of the sessions suite unchanged
- `apps/daemon/test/backend-workspace-operations.test.ts` (new)
- `apps/daemon/test/backend-workspace-sessions.test.ts`: uses the shared fixture; operations now the live list; `POST commands` through a session is 400 (policy) instead of 404 (unrouted)

`apps/daemon/src/daemon.ts` is unchanged: its adapter already re-checks the route and forwards `body` with `duplex: 'half'`; it now receives a string for JSON operations.

## Interface

Unchanged: `POST /v1/machines/:id/workspace-sessions`, `POST /v1/workspace-sessions/:id/renew`, `DELETE /v1/workspace-sessions/:id`, and `GET|PUT|POST /v1/workspace-sessions/:id/<native target after /v1/>` (POST is new) with the backend bearer and `x-clowdy-backend-protocol: 1`. Response: native status and bytes, headers limited to the existing six. Request headers forwarded: `If-Match`, `If-None-Match` (JSON operations forward none; the worker sets `content-type: application/json`).

New exports from `@clowdy/protocol`: `BACKEND_WORKSPACE_BASE_OPERATIONS` (the original seven, in order), `isBackendWorkspaceLiveOperation`, `negotiateBackendWorkspaceOperations`, `backendWorkspaceBody(operation)` (`none | bytes | json`), `backendWorkspaceDeadlineMs(operation)`, `parseBackendWorkspaceBody(operation, raw)` (canonical JSON or null), `MAX_BACKEND_WORKSPACE_JSON_BYTES` (1 MiB), `MAX_BACKEND_WORKSPACE_BATCH` (10 000, the native batch limit). `BackendWorkspaceMethod` gains `POST`. `BackendWorkspaceRoute` keeps its four fields. `BACKEND_WORKSPACE_LIVE_OPERATIONS` now lists 31 operations, the base seven first.

### Operations

IDs are `[A-Za-z0-9_-]{1,200}`; `path`-like values are folder-relative (no leading/trailing `/`, no `\`, control characters, empty, `.` or `..` segment, ≤ 4096); unknown or duplicate query keys fail; every row has exactly one method and transport.

| Operation | Native target | Query / body |
| --- | --- | --- |
| health, snapshot, events, fs-list, fs-read, fs-write, fs-watch | unchanged | unchanged |
| fs-find | `GET projects/:p/fs/find` | folderId*, workspaceId, query (≤ 1000, no control chars) |
| fs-search | `POST projects/:p/fs/search` | no query; body `{folderId, workspaceId?, query 1–1000, matchCase?, wholeWord?, exclude? ≤ 1000 × ≤ 4096}` |
| fs-folder | `POST projects/:p/fs/folder` | body `{folderId, workspaceId?, path}`; path named (not the folder itself) |
| fs-move, fs-copy | `POST projects/:p/fs/move\|copy` | body `{folderId, workspaceId?, moves\|copies: [{from, to}] ≤ 10 000, overwrite?}`, named paths |
| fs-delete | `POST projects/:p/fs/delete` | body `{folderId, workspaceId?, paths ≤ 10 000}`; named paths, so never the folder itself |
| path-resolve | `GET projects/:p/path/resolve` | folderId*, workspaceId, path* relative only: no `~`, no absolute, no `:` |
| project-snapshot | `GET projects/:p/snapshot` | none |
| project-worktrees | `GET projects/:p/worktrees` | fresh=1 only; the targeted form (folderId + absolute path) is refused |
| project-docs | `GET projects/:p/docs` | workspaceId |
| project-files | `GET projects/:p/files` | workspaceId, query, limit (≤ 3 digits) |
| chat-items | `GET chats/:c/items` | after |
| run-items | `GET runs/:r/items` | history (page\|changes), after, before, cursor (token) |
| run-item-image | `GET runs/:r/items/:i/images/:m` | none |
| task-detail | `GET tasks/:t/detail`, `GET projects/:p/tasks/:key/detail` | none |
| task-comments | `GET tasks/:t/comments` | limit, cursor (token `[A-Za-z0-9:._-]{1,256}`) |
| archived-tasks | `GET projects/:p/archived-tasks` | limit, cursor |
| git-folder | `GET projects/:p/git` | folderId |
| git-head, git-status, git-branches | `GET projects/:p/git/head\|status\|branches` | folderId*, workspaceId |
| git-changes, git-viewed | `GET projects/:p/git/changes\|viewed` | folderId*, workspaceId, scope (`parseGitScope`) |
| git-file | `GET projects/:p/git/file` | folderId*, workspaceId, scope, path*, oldPath, from (7–64 hex) |

`*` required. Still refused before the machine: Git writes and `POST/DELETE git/viewed`, `git/pull-request(s)`, `git/github-access` (machine GitHub credentials), `projects/info`, `chats/:id/workspace`, attachments and annotation routes, workflow runs, commands, interactive, terminals (including `terminal-stream`, recognized but not live), servers, previews, backend account and admin routes.

### Checks on each side

- Backend: authenticate + `authorizeWorkspace` + epochs (`owned`), route table, operation in the worker's negotiated set, conditional header bounds, `content-length` against 8 MiB (bytes) or 1 MiB (JSON); JSON read whole within 1 MiB (413 above), parsed and checked with the strict schema (400 otherwise), session re-validated after the body arrives, then only the canonical JSON is sent. Slot limits unchanged (64/8/16).
- Worker: route table again, operation in its negotiated set, body flag matching the operation, upload capped per kind; JSON read within 1 MiB, checked again with the same schema, canonical string forwarded with `content-type: application/json` only. A refused body answers `error` (client 502), the native daemon is not called.
- Daemon adapter: route table a third time, fixed loopback, private token, `redirect: 'error'`.
- Native daemon: its own zod schemas, place and project resolution, link/boundary (`outside`), versions, batch semantics.

### Deadlines

The worker waits 10 s for a native answer to start, 75 s for `fs-search`, `fs-find`, worktrees, docs, file names and the Git reads (native search limit is 60 s). The backend waits that plus 5 s. The HTTP idle limit is 60 s for fast answers, 90 s for the slow ones, none for event streams.

### Mixed versions

The backend's `bound` now names its live operations. A current worker answers `ready` with the overlap in canonical order (`negotiateBackendWorkspaceOperations`); unknown names are ignored. A backend from before negotiation sends `bound` without a list, so a current worker answers with exactly the base seven, which that backend's strict equality check expects, and refuses (4002) anything else. A worker from before negotiation answers with the base seven; the current backend accepts any non-empty, duplicate-free subset of its live operations, records it per worker, offers it as `session.operations`, and refuses other operations with 400 `This machine does not support this workspace request` before sending anything. A second `ready` or an unknown operation closes the socket with 4002.

## Checks

| Command | Result |
| --- | --- |
| `bun run test -- src/backendWorkspace.test.ts` in `packages/protocol` | exit 0, 139 passed |
| `bun run typecheck` in `packages/protocol` | exit 0 |
| `clowdy with-lock tests -- bun test test/backend-workspace-operations.test.ts test/backend-workspace-sessions.test.ts --timeout 30000` in `apps/daemon` | exit 0, 22 pass (8 new, 14 existing) |
| `clowdy with-lock tests -- bun test test/backend-workspace-sessions.test.ts test/backend-workspace-operations.test.ts test/backend-worker-routes.test.ts test/backend-machine-workspace.test.ts test/backend-auth.test.ts test/backend-upgrade.test.ts --timeout 30000` | exit 0, 70 pass |
| `clowdy with-lock tests -- bun test $(ls test/backend-*.test.ts) --timeout 30000` (36 files) | exit 1, 294 pass, 2 fail: `backend-local-task-status` "a local chat on a backend task sends its run status…" and `backend-invitations` "v13 upgrade recovers invitation authority…", the same two recorded as pre-existing on base `1efebb793` in `stage2-streaming-evidence.md` |
| `bunx tsc --noEmit -p .` in `apps/daemon` | exit 1, 18 errors, the recorded baseline (desktop `httpFileSystem`/`httpTransport`/`requestScheduler`, `browser-electron`, `interactive-execution-diagnostics`); none in changed files |
| `bunx biome check` on the nine changed protocol/daemon source and test paths | exit 0; `git diff --check` exit 0 |
| `bunx vitest run src/main/backends/workspaceConnection.test.ts src/main/backends/workspaceService.test.ts` in `apps/desktop` (read-only compatibility check of the parent's adapter) | exit 0, 24 passed |

What the disposable fixtures showed (backend store + backend server + native daemon harness enrolled through `/v1/backend-worker/pair`, temp folders and a temp Git repository):

- find, content search and path resolution (`src/b.ts`, `''`, a missing path) through the session equal the native answers in status, content type and JSON
- folder creation, copy of a folder, move of a file and delete of a folder and a file act on disk and answer `{ ok: true }`; a move onto an existing file answers 409 `exists` and a copy from a missing path 404, each equal to the native refusal
- refused with 400 and nothing changed: delete of `''`, delete of `../outside`, move from `/etc/hosts`, an unknown body key, `~/x` with a bad workspace id, an empty search, malformed JSON, an absolute or `~` path resolve, search by GET, the targeted worktrees form; a 1.2 MB delete body → 413
- project snapshot, worktrees (plain and `fresh=1`), docs, file names, chat items, task detail by id and by key, comments, archive, Git folder, head, status, changes (`uncommitted`, `all`), branches, file diff, viewed marks, and two native refusals (missing task, unknown commit) equal the native answers; status lists the untracked file, the diff carries the edited text, comments carry the comment
- a hand-driven worker answering with the base set gets `bound` with the live list, its session offers the base set, `fs-delete` and `git-status` are refused 400 with the machine message and never sent, `health` still goes through
- a worker offering an unknown operation is closed with 4002 and no session opens (409)
- a search the hand worker never answers: the canonical body and `end` reach the worker, the client aborts, the worker receives `cancel` for that request
- a member's delete whose body is still arriving when the owner revokes the grant answers 404 and the file stays
- a current worker under a hand backend sending `bound` without a list answers with exactly the base seven and closes 4002 on an `fs-find` request without a native call; with a list containing an unknown name it answers with the live list, answers `error` to a delete body with `../../etc` without a native call, and forwards a valid body as canonical JSON with only `content-type: application/json`

## Gaps

- Not exercised with real data: `run-items` and `run-item-image` (the fixture has no run or tool image), `chat-items` with content, worktree lists with real worktrees, `workspaceId` variants, Git reads of a commit or turn scope, `fs-search` with `exclude`.
- The long deadline is set but not waited out: no test holds a request for 75–80 s; the abort test proves cancellation, not the timer.
- The worker answers `error` (client 502) when its second body check fails; the backend's own check makes that unreachable with a correct backend.
- Absolute paths in agent output cannot be resolved remotely (`path-resolve` takes place-relative paths only); the client has to strip the place root first. The targeted worktree read used by removal confirmation is not available remotely.
- Remote JSON bodies stop at 1 MiB, below the native 8 MiB: a delete or move of thousands of long paths needs batches.
- Watch events caused by remote mutations were not separately asserted; fs-watch itself is unchanged.
- Not done: terminals, interactive requests, commands, Git writes, pull requests, previews, desktop renderer use, packaged Linux worker, live host, full suite, app restart, commit or PR.
