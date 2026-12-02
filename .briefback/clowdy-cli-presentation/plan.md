# Clowdy CLI activity

**Goal:** Show session CLI activity as concise, trustworthy chat lines.

**Approach:** Recognize only shell calls whose executable and syntax are unambiguous. Use the actual completed result to describe the operation; keep the existing shell display for errors, unsupported input, and incomplete or unrecognized results. Preserve task links and expose meaningful results when needed.

**Decisions**

- Cover the current task, thread, chat, workflow, conditional worktree and git attribution commands
- Do not execute commands or read files to interpret activity
- Keep redirects, pipelines, compound commands and ambiguous quoting in the shell display
- The parent integrates, verifies and commits the shared checkout

## Stage 1 — Stream activity

**Depends on:** None.

- [x] Complete
  - [x] Recognize supported provider command inputs conservatively
  - [x] Present supported operations with an accurate result and useful identifiers
  - [x] Preserve errors, meaningful results, task links and stream grouping
  - [x] Run focused behavior checks and lint, then review

**Files:** `apps/desktop/src/renderer/stream/` rendering and tests.

**Done when:** Current CLI operations have useful compact presentations with safe fallback and focused tests pass.

**Verify:** `bunx vitest run src/renderer/stream/ToolCard.test.tsx src/renderer/stream/clowdyActivity.test.ts` and Biome on the changed stream files from `apps/desktop`; the parent runs the integrated gate and provider checks.

**Commits:** `7e099f3d` — compact Clowdy command activity; `03d9fd51` — separate formatters and correct task and thread presentation. Checked: 102 focused tests, desktop typecheck and scoped Biome passed; integrated affected gate 19/19, exit 0; real stream fixture at two widths checked task read, thread heredocs, errors and Codex wrapping. Real Claude, Cursor and Codex calls were observed on a scratch daemon before the final refactor, with corresponding shapes covered by tests. Not checked: packaged app, Windows, physical pointer, or live providers after final refactor.

**Limits:** Compound or ambiguous shell expressions fall back to the shell view; safely recognized heredocs and file-backed calls have Clowdy activity rows. Errors and exceptional details remain accessible. Existing 14px icons are used by group.

## Stage 2 — Simplify results and navigation (`CLO-445`)

- [x] Keep metadata-only results compact, preserving meaningful output, pagination and errors
- [x] Make disclosures operable across the header and by keyboard, with independent task and thread chips
- [x] Open successful spawn results at the actual child chat, and keep resolvable created tasks to a chip
- [x] Verify focused checks, independent review and isolated actual-stream Electron interactions; parent integrates and commits

### Operation matrix for review

This table records the current formatter's intended paths; unusual shapes fall back to the shell where indicated. A task chip navigates only when the task can be resolved; a thread chip uses the returned thread ID when the chat can be opened.

| Operation | Header and navigation | Details |
| --- | --- | --- |
| task create | Created task + task chip when resolved | None when resolved; unresolved rich result retains details |
| task get | Read task + task chip when resolved | None when resolved; unresolved uses shell |
| task update (status only) | Task + chip + new status | None |
| task update (other) | Updated task + chip when resolved | None when resolved; unresolved result retains details |
| task link | Linked task + chip | None; unresolved uses shell |
| task list | Listed count and page/total | Task titles, status, progress, scope counts and archived total |
| task comments | Read task comments + task key/chip | Comments and pagination |
| task comment | Commented on task + key/chip and short text | Long text and result in details |
| task location-add | Added task location + key/chip | Location path and relevant branch/PR information |
| task location-update | Updated task location + key/chip | Location path and relevant branch/PR information |
| task location-remove | Removed task location + key/chip | Removed location identifier |
| task archive | Archived tasks, with short key list where possible | Otherwise archive result and cancellation information |
| task unarchive | Restored tasks, with short key list where possible | Otherwise restored result |
| thread spawn | Started thread + title chip when available | Request/result for exceptional or non-file-backed results |
| thread list | Listed count, page and total when known | Exceptional states, background work, workflow affiliation and omissions; unrecognized shapes use shell |
| thread tell | Sent/queued thread message + recipient and short text | Long message and delivery |
| thread stop | Stopped/not stopped + target and state | None for recognized result |
| thread wait | Waited for thread + title or ID | State, output and background work |
| thread output | Read thread output + title or ID | State and output |
| thread log | Read thread log + title or ID | State and log lines |
| chat read | Read chat + title or ID | Messages or fragment and pagination |
| chat find | Searched chat + ID | Matches and pagination |
| chat field | Read chat field + ID | Field and text |
| chat search | Found count and page | Chat titles, states, background work and worktree |
| chat tell | Sent/queued chat message + recipient and short text | Long message and delivery |
| workflow validate | Validated workflow | Request and result; failures use shell |
| workflow run | Started/queued workflow + name or ID | Note, or request and result when needed |
| workflow stop | Stopped/not stopped workflow + ID | Nonstandard results retain details |
| workflow status | Read workflow status + ID | State and result |
| workflow history | Read workflow history + ID | Calls and pagination |
| workflow list | Listed count and page/total | Workflow names, states, phases, call counts and errors |
| git pr-attribution | Attribution enabled/disabled | None |
| worktree name | Renamed branch + old and new names | None |
| Other commands and generic tools | Existing tool header, command or target | Input/output and errors via ordinary disclosure; compact file operations retain existing behavior |

Errors, malformed results, unrecognized commands and unsafe shell syntax use the ordinary shell display, including error details. Running calls retain their live presentation. This matrix is a source audit, not a claim that every row has been exercised in Electron.

Generic result details suppress diagnostic timestamps, model names, thread/run IDs and cursor tokens, retaining message and comment chronology; unsupported structured values and command errors use the ordinary shell view, where raw output is retained. Workflow-list failures are shown as readable error text. Generic tool inputs and outputs still use the standard expandable shell or tool view; raw output is intentional for unrecognized tools and malformed or unsupported results.

**Stage 2 commit:** `cd0ae370` — simplified activity details, full-row disclosure and thread navigation. Checked on macOS: 116 focused tests, desktop typecheck and Biome passed; affected gate 19/19 (16 cached), exit 0; isolated Electron stream checked navigation, mouse hover, counts and disclosure. Not checked: packaged app, Windows or live provider events after this change.
