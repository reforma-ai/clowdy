# Runtime speedup

**Task:** `CLO-955`. **Goal:** cut the slowest everyday waits by about 10x and prove each with the same measurement before
and after. A stage that finds no 10x reports the real number; no figure is rounded up.

## Evidence (26 December 2026)

Live daemon log (`tools/slow-routes.ts`), only requests that took over 5 s are logged:

- Cheap background reads (under 100 ms of work) logged since 20 December waited a median of 6.6 s and p95 of 14.9 s in the queue.
  Over the whole log `/v1/servers` runs 1 ms and waits 28 s, `/v1/agents/:id/models` 0 ms and 27 s, `/v1/skills` 2 ms and 18 s.
- The four background permits of a session (`MAX_INTERACTIVE_BACKGROUND`) are held by slow reads. Slot-seconds since 20 December:
  worktrees 17,835, pull-requests 10,577, pull-request 3,520, chat pull-requests 2,152.
- `POST /v1/commands` was logged 69 times at a median of 11-18 s: 67 worktree removals and 2 chats made with a worktree (found by `CLO-960`).
  On a throwaway copy, `git worktree remove` spends 8.2 s deleting 68k files; renaming the folder takes 0.05 s.
- Worktree list on a clone of the data with the daemon's own git (`tools/worktree-list.ts`, copied into `apps/daemon` to run):
  5.5 s and 91 processes for the project with 13 worktrees; `git status` is up to 2.6 s each when four run at once.
- `git status` in a repository of 68k files, one at a time: 300-320 ms as the daemon runs it, 961 ms in a worktree whose index is
  stale (`GIT_OPTIONAL_LOCKS=0` never saves the refresh). With a private copy of the index (`GIT_INDEX_FILE`) and
  `core.untrackedCache=true`: 106-108 ms in all four. The user's index is not touched. fsmonitor was not tried.
- The `git` wrapper first on the agents' PATH (`cli/shim.ts`) costs about 18 ms a call, the real git 5 ms. The daemon does not use it.
- Live window while an agent works: renderer about 32 % CPU, GPU process 28-39 %. Suspects, not proven: `Spinner` animates
  registered custom properties and `Shimmer` animates `background-position`, both restyle and repaint on every frame.
- `./clowdy dev` builds the renderer with `NODE_ENV=development`, so React runs in development mode in the app the user uses daily.
- The database is 2.4 GB: `stream_items` 1.4 GB, `tool_images` 441 MB, `events` 259 MB (66k rows).

## Settled

- The daemon decides which permits a route uses, by route, so clients and older servers need no protocol change.
- Kept results may be shown while they refresh. Reads that a removal, merge, discard or switch acts on always ask git.
- Never write to a user's repository, index or git config to make a read faster.
- The backend rewrite (`CLO-941`) is separate: do not restructure `apps/daemon/src/backend` beyond `backend/worker`.
- A worktree removal may answer once the tree is moved aside and git forgot it, with the files deleted afterwards. A tree that changed since
  the check is moved back and refused, as git refuses it today; only recorded folders are ever swept.
- Looks do not change unless an effect cannot be made cheap; then keep it as close as possible and say so.

## Stages (independent, each in its own worktree)

| Task | Stage | Owns |
| --- | --- | --- |
| `CLO-956` | Request queue | `apps/daemon/src/http/interactive-*`, `packages/protocol/src/interactive.ts`, `packages/app/src/daemon/` |
| `CLO-957` | Git reads | `apps/daemon/src/git/`, `src/github/`, `src/gitlab/`, `src/lib/cache.ts`, `src/domain/{git,worktrees,workspaces,chatPullRequests}.ts`, `src/cli/shim.ts` |
| `CLO-958` | UI | `packages/components`, `packages/styles`, `packages/app/src/{stream,shared,shell,features}` except `features/backends` and `features/remote`, `apps/desktop/scripts/dev.ts`, `apps/desktop/vite.config.ts` |
| `CLO-959` | Remote connections | `apps/desktop/src/main/{backends,remote}`, `packages/app/src/features/{backends,remote}`, `packages/app/src/stores/`, `apps/daemon/src/backend/worker/` |
| `CLO-960` | Database and commands | `apps/daemon/src/domain/{workspaceRemoval,worktreeRemovalJournal}.ts`, `src/maintenance/worktreeCleanup.ts`, `apps/daemon/src/{db,runs,commands,engine,retention.ts,store.ts,daemon.ts}`, `src/http/routes.ts` |

A change needed in another stage's files goes in the report. The coordinating chat integrates, runs the final gate and opens the pull request.

- [x] CLO-956 merged: `39f08b6ee`, `84fcae3cb`, `48ff26d23`. Rerun by the coordinating chat on the merged code, 12 slow reads of 3 s open: cheap
  read starts after 8,900 ms before, 1.2-1.4 ms after. Badge reads leave one slow permit free. Left as it is: four
  cold agent or model reads at once (about 5 s each) still share the cheap permits.
- [x] CLO-957 merged: `43129d3c7`, `073fd0346`, `072f16e54`, `f8b7c8581`, `72c99a220`, integration `a4965980f`. Measured by the coordinating chat
  on the merged code, two interleaved rounds, output identical in all six projects. Largest project (13 worktrees, 68,000 files): list
  after anything changed 5,512 to 2,790 ms, kept 254 to 24 ms, first ever 6,263 to 5,950 ms;
  `placeStatus` 315 to 99 ms; git wrapper of agents 16.5 to 7.5 ms (final code, one more round). Worse: the first count of a big tree with submodules after its
  index changed, 291-941 to 449-1,207 ms, once (then 92-95 ms). Dropped at integration: answering an old count or pull request while a
  new one is read (the app does that itself, and the old one stayed until its next ask)
- [x] CLO-958 merged: `4baa0d63c`, then `9c3bf3458`, `88b6e8d22`, `24700bf92`, `eaf0be6c9` by the coordinating chat. Rerun on the final build, three interleaved
  pairs: opening another chat 1,076 to 204 ms, input while an answer streams 92 to 41 ms, frames while streaming 32 to 84 a second. While an agent
  works the renderer uses 42 to 20 % of a core and the GPU process 50 to 16 %. Part of it is production React in `./clowdy dev`. Looks: endless
  animations move at 24 steps a second. Worse: with nothing running, main-thread work
  rises from about 72 to 94 ms a second, though the GPU process falls from 22 to 14 % and the renderer stays about the same
- [x] CLO-959 merged: `181a5f7c8`, `d0cd5a849`, `1c368c6be`, `a8579c19d`. About 2-3x, not 10x. Rerun on the merged code, one sample: recovery after a
  drop 827 -> 306 ms at 80 ms of latency and 2,052 -> 765 ms at 250 ms, requests 4 -> 0, bytes 27.8 -> 2.2 KB. App startup did not get faster.
  Not exercised: real SSH and TLS, system sleep, the packaged app. Raw JSON (about 9,000 lines) leaves the tree
  before the pull request; the notes keep the tables.
- [x] CLO-960 merged: `a08d76568`, `139ae2eaa`, `68186554e`. Adds migration 76. Checked on the merged code: 315 daemon tests, types, lint, and a
  backup made after a kill with 25 MB in the WAL (5,000 of 5,000 rows, integrity ok, with and without another reader). Measured by the
  stage, not rerun: removal answers in 0.4-1.4 s instead of about 5 s, backup 17.2 s to under 0.1 s, p99 of paced writes 19-25 to
  1.1-1.7 ms. Worse: the longest write of an unpaced burst, 55-65 to 94-278 ms, about once per 64 MB written
- [x] First independent review, of the three merged stages at `6f748fb8e`: one valid finding (a resumed device showed its last state before
  the replay), fixed. Not changed: the item query reads `kind` from the start of the body and misses an escaped name (`us\u0065r`); the two
  writers use `JSON.stringify`, which never writes one. Seven app tests fail with and without this work (`Screen.test.tsx` 6,
  `CloudOnlyMode.test.tsx` 1)
- [x] Second independent review, of the git stage at `a4965980f`: one valid finding (after a repository changed to the App, its access read
  as fine for up to 15 s though its configuration is refused; runs were never affected), fixed. Accepted: a resumed device shows its last
  state when it answers, not when the last missed event is in; they follow in the same stream, and the local feed resumes the same way.
  A second reviewer took the index races, the git wrapper, kept counts and list equality. Fixed: a shared index
  written beside the person's own with `core.splitIndex` on, a repository added inside between the look at the index and its copy, a copy that goes away under a read,
  a base named by a remote's `HEAD`, a base whose commit is gone, a `HEAD` that is a link. Two findings came from forgetting one tree at a time, which only helped a few
  buttons within 10 seconds: it is gone, and every change forgets every tree. A run of the switch tests also found two that stalled `status` through `core.fsmonitor`, which
  the reads turn off: they stall `git status` itself now, and still fail when the guard reads the runs too early
- [x] Interface review, by a second reviewer in a window and by the review thread. Fixed: a jump right after a chat opened was undone, a resize during an answer
  moved the reading position, focus rings were clipped, the corner mascot left the shared clock. Left: a text shimmer could lose its animation if its tag changed
  while it runs, which no screen does. Not tested: the real clipboard, a minimised window, screen readers, touch, Windows
- [x] Final gate: types and lint clean. Components, file-manager, i18n, icons, lib, protocol, system-skills and desktop pass. The app, web and daemon suites fail only
  tests that also fail on `c545b5c3f`: app 44 (`Screen` 6, `ComposerQuote`, `ComposerRenderCount`, `useFolderRepository`, `ProjectsPage`, `ManageLabelsDialog`, `TitleBand`,
  `CloudOnlyMode`, `subagents`), web 5 (session sign-out), daemon 18, one of them fixed since (`f5c9cb24e`). One daemon and one web test timed out once under load and pass alone.
  Two app stand-ins lacked browser methods the animation clock calls; completed
- [x] Merged into `next` with pull request #117 and into `main` with #116

## Rules for every stage

- **The user's app is live.** Never stop, restart, rebuild or write to it, its checkout or its data
  folder. Reading its log or sampling its processes is fine.
- **A daemon must never start on real data, nor on a clone of it as it is.** Startup kills the processes the database names and connects to
  the cloud as this machine. Use a scratch `CLOWDY_DATA_DIR` with made-up data, or open a clone in a script that starts no daemon. A clone:
  `cp -c` of `clowdy.db` and its `-wal` into a private folder of your own under `/tmp`, removed at the end. It holds private chats: print
  counts, sizes and timings, never contents. Do not load the production cloud.
- **Measure, then change, then measure the same way.** Other stages use the CPU too: interleave before and after, report medians, and
  give counts that load cannot move (processes, queries, renders, frames, round trips, bytes) beside the milliseconds. Keep benchmarks
  worth repeating in `.briefback/runtime-speedup/tools/` and findings in `research/<stage>.md`.
- **Keep commands quick.** Run independent test files or checks at the same time in one call, a benchmark in about a minute, unless a
  reliable answer needs longer. Skip no check for speed, and do not start so many at once that the machine is overloaded.
- Behaviour stays correct: a kept result is dropped when the daemon, a run or a git write changes what it says.
- Commit each verified slice in your own worktree with the trailer `Co-Authored-By: Clowdy <noreply@clowdy.app>`. Do not push, merge or
  open a pull request.
