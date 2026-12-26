# Request queue (CLO-956)

`tools/request-queue.ts`: the real client transport and the real session over a local WebSocket, made-up route bodies. Before is c545b5c3f.

| Measure | Before | After |
| --- | --- | --- |
| Cheap read starts, 12 slow reads of 5 s open | 14,901 ms | 1.0-1.3 ms |
| Same, new client with a daemon that has one pool | 14,901 ms | 0.9-1.2 ms (3 slow reads at once, not 4) |
| Cheap read starts, 80 slow reads of 1.5 s open | 29,986 ms | 1.0-1.3 ms |
| Command starts on the foreground socket | 1 ms | 1.3 ms |
| Slow reads at once, one session | 4 | 4 |
| Answer of 3.1 MB, one reader (4 alternating pairs) | 9.3-11.9 ms | 4.9-6.4 ms |

These are queue times. The real reads were not timed in the user's app, which runs the old build.

## Why it waited

- The app sends the feed, metadata and Source Control on one background socket. Its slow and cheap reads shared 4 permits, first in, first out.
- Fixing only the daemon moves the queue: 64 open slow reads fill `maxPending`, and cheap reads then wait in the client.
- `scheduleMetadataReads` (2 metadata permits) no longer matters here: only requests that stay on HTTP pass it.

## What changed

- `isSlowRead` (`packages/protocol/src/interactive.ts`) names the slow routes for both sides.
- The daemon runs them on 4 permits per session, and at most 12 for all sessions (`MAX_SLOW_READS`), sessions taking turns. Cheap reads keep their 4.
- `ready` gained the optional `limits.maxSlow`. An older client ignores it. Without it the client leaves one background permit of an older daemon free.
- The client holds slow reads to half of `maxPending`; cheap requests pass the ones that wait.
- A shared read is copied only from the second caller on. Of a 3.1 MB answer the copy took about 5 ms, all framing and parsing about 3 ms.

## Left alone, and why

- Sharing one answer between sessions: `changedFiles`, the pull request caches and the agent list already join identical work and know when to
  forget it. The queue does not see runs or HTTP writes, so a join there could hand out an answer from before a change.
- `agents` and `models` without `probe=1` stay cheap: their median is 0-1 ms. A cold one takes about 5 s, so four cold ones together can still hold the cheap permits.
- `projects/info` stays cheap at a median of 0.1-0.3 s, but its p95 is 2 s.
- `BranchPullRequests` (`packages/app/src/features/changes`) sends up to `MAX_INTERACTIVE_BACKGROUND` reads at once. These now take slow permits; the numbers are equal, but the
  constant should be `MAX_INTERACTIVE_SLOW`, and at 4 it can keep a worktree list waiting.
