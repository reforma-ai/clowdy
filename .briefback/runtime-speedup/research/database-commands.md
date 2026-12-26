# Database and commands (CLO-960)

Measured 26 December 2026 on an APFS clone of the live database (2.4 GB) and on a scratch daemon with made-up data. Other stages used the
CPU at the same time, so ranges are given where runs differed. Result hashes of old and new code were equal on every read.

## The slow commands

69 `POST /v1/commands` entries, each matched to its stored receipt by the shape of the result:

- 67 are `workspace.remove` with the branch deleted (median 12.4 s, max 77.7 s). `git worktree remove` deletes every file before it answers.
  In a 68k-file tree: remove 8.2 s, rename 0.05 s, forgetting the record 0.12 s, branch 0.07 s. **Fixed.**
- 2 are `chat.moveToNewWorktree` (max 21.6 s). It waits for `createStandaloneWorktree` (`domain/workspaces.ts`): repository reads,
  `git worktree add` with its checkout, then the folder's setup commands. **Handed over to CLO-957**, which owns that file.

## Before and after

| Path | Before | After |
| --- | --- | --- |
| Worktree removal, answer (68,314 files, 2 runs) | 4.90, 5.38 s | 1.38, 0.44 s |
| Worktree removal, files gone | 4.90, 5.38 s | 5.94, 4.76 s |
| Backup before a migration | 17.2 s | the whole upgrade 95 ms |
| Paced streamed writes, p99 | 19-25 ms | 1.1-1.7 ms |
| Paced streamed writes, total time blocked | 824, 1366 ms | 215, 56 ms |
| Unpaced writes (as fast as they go), p99 | 5.4-7.5 ms | 0.7-1.2 ms |
| Unpaced writes, longest | 55-65 ms | **94-278 ms, worse** |
| History first page, largest chat (8 queries) | 19-27 ms | 9-12 ms |
| History first page, p75 / median chat | 2.0 / 0.8-1.6 ms | 1.0-1.8 / 0.6-1.2 ms |
| Whole stream, largest chat | 72-77 ms | 36-50 ms |
| Largest project snapshot (8 queries, 7.4 MB) | 24-48 ms + 10-30 ms JSON | 21-26 ms + 11 ms JSON |
| Root snapshot (14 queries, 72 kB) | 1.0-4.6 ms | 0.9-1.0 ms |
| Chat list | 6.2-11.7 ms | 4.4-6.8 ms |
| Chat search | 0.34-0.63 ms | 0.35-0.39 ms |
| Event catch-up, 71,571 events (360 queries) | 147-836 ms | 155-161 ms, code unchanged |
| History changes, 1000 revisions | 488 queries | 328 queries, no faster in time |

The reads were never the seconds the user waits for. Where a range of "before" is wide, the lower end is the fair comparison.

## Event loop

Scratch daemon, 6 scripted agents, 1500 chats, 24 s, old and new alternated twice (`tools/scratch-daemon.ts`):

| | Old | New |
| --- | --- | --- |
| Loop delay p99 | 6.7, 7.7 ms | 5.3, 4.2 ms |
| Loop delay max | 29.6, 56.3 ms | 24.1, 21.0 ms |
| Text flushes over 4 ms | 22, 17 | 3, 2 |
| History page p50 | 13.4, 13.2 ms | 13.4, 9.1 ms |

CPU profile (`bun --cpu-prof`, new code): 4,828 samples in 30.8 s. Outside the harness's own setup nothing dominates: transactions 491 samples,
HTTP handlers 332, event streams 243, status reads per engine event 124. Counts are used because the sampler charges idle time to the last frame.
The live daemon, sampled for 12 s, was mostly idle too. Its long waits are queueing and git, not SQLite.

Synchronous calls that remain: `ps` in `engine/process.ts` (about 20 ms, on stop) and `runs/processes.ts`; `git()` in `domain/workspaces.ts`,
`git/init.ts` and `domain/projects.ts`.

## SQLite settings

- **Checkpoint:** moved to a worker, 2 s after the first commit. The main connection keeps a bound of 16,000 pages (64 MB) and returns to 1000 if
  the worker fails. A stall about once per 64 MB of WAL remains.
- **`synchronous`:** left at NORMAL. Durability of accepted commands is as before.
- **`cache_size`:** left alone. 64 MB: 84 and 81 ms for 60 chats, today 83 ms warm.
- **`mmap_size`:** left alone. 1 GB: 67 and 65 ms, about 20 % faster on reads that take 1 ms. Not worth turning a disk error into a crash of the daemon.
- **Index on the item kind:** not added. Building it takes 9-14 s and the desktop waits 15 s for the start. A `GLOB` prefix check in front of
  `json_extract` gives most of the gain.

## Proposals, not done

1. `runs[].result` is 4.4 of the 7.4 MB of the largest project snapshot and only the task activity detail shows it; 1,509 of its 1,544 chats are
   archived. Load both on demand. Needs the protocol and the app.
2. Archived chats hold 355,598 of 420,558 stream items, 1.0 of 1.47 GB, and tool outputs are most of it. Move old bodies to a second database file, in
   small steps while idle, read through the same query. `tool_images` (462 MB) fits files on disk better, by content hash.
   Neither slows a read today; they cost disk, and the time to copy or compact.
3. Deleting a large chat holds the loop: 250-430 ms for one stream of 4,400-4,900 items. Delete in chunks, as the event pruner does.
   It was left because the delete and its receipt are one transaction today.

## Tests

Three daemon tests fail the same way on the commit this stage started from: `threads.test.ts` (per-role denial, `plan_update`),
`workflow-store.test.ts` (saving a run and a call, one more `chat.upserted`), `backend-tasks.test.ts` (task_location prUrl to the root chat).
