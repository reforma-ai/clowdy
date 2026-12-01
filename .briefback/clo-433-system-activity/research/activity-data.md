# Activity data

## Summary

One renderer store, `ActivityStore`, is the global indicator. It does not open a space to draw that indicator. It starts from the compact `activity` object on `GET /v1/snapshot`, then applies the same global event feed the window already follows. Unread is not a daemon fact. This app remembers seen completions, and an unsent draft hides a completion, both in the page's `localStorage`.

A system icon that shows a different count from the title band has forked this store. A client in the main process that only reads the snapshot will miss the seen marks and the drafts.

## How it works

`rootSnapshot` in `apps/daemon/src/domain/snapshots.ts` puts `activitySnapshot` on every root snapshot, in the same read transaction as the cursor. `GET /v1/snapshot` (`apps/daemon/src/http/routes.ts`) returns that object. `RootSnapshot.activity` is optional in `packages/protocol/src/events.ts` so an older daemon still parses. `ActivityStore.applySnapshot` sets `supported` from whether the field is present. A missing field leaves the indicator `unavailable` for the life of that connection. `ActivityStore.test.ts` covers that case.

The snapshot is two lists, not full space snapshots:

- Chats: every chat with `archived_at` null, plus archived ancestors of those chats. The recursive query walks `parent_chat_id`. An archived chat with no visible descendant is absent. Daemon test `the activity snapshot keeps an archived ancestor of a visible thread` in `apps/daemon/test/projects.test.ts` locks the ancestor in and the unrelated archived chat out. That test was read, not re-run.
- Runs: non-archived orchestrator runs of non-archived chats, whatever their status, and non-archived child runs whose status is `running`, `waiting_background`, `waiting_user`, `queued`, or `blocked`. A finished sub-agent is not in the compact snapshot. Fields are the picks `ActivityChat` and `ActivityRun`. The daemon test `the root snapshot includes a compact view of work in every space` expects no `sessionId` and no `queue`.

`GET /v1/events` without `projectId` is every project's log (`eventStream` in `apps/daemon/src/http/sse.ts`). The renderer subscribes that way (`HttpTransport.#follow`). `ActivityStore.applyEvent` keeps `chat.upserted`, `run.upserted`, deletions, `stream.truncated`, and project add or delete. It ignores a cursor it has already passed. Events carry the full chat or run, so the live maps are richer than the snapshot rows. The store still keys off the activity fields.

`ActivityStore.spaces` then decides what the person sees:

- A row is "working" when `shownRunStatus` is `running` or `waiting_background` and the run is not archived. `shownRunStatus` (`packages/protocol/src/domain.ts`) reports `waiting_user` when `awaitingUser` is set on a running or background-waiting run. Those runs, and runs that are `queued` or `blocked`, are not working rows.
- A waiting parent in `waiting_background` counts, and so does each working child, once each. `ActivityStore.test.ts`: "counts a waiting parent and two working children…", total 3.
- A non-terminal run marks its ancestor chats busy. A succeeded chat under that chain is not listed as unread. "does not show a completion under a still active thread".
- Unread uses `ProjectUi.hasUnreadCompletion`: status `succeeded`, `finishedAt` set, and `finishedAt` newer than the seen mark for that run or the project's watermark. Only a root chat becomes an unread row and adds to `unreadTotal`. A thread can still set the space's `unread` flag and not appear in the global list or count. "places active descendants under inactive ancestors and keeps completed threads unread without listing them" expects `unreadTotal` 0 and `space.unread` true.
- An unsent composer draft or a pending file on that chat suppresses its unread row. Drafts live in `existingChatJournal.ts` under `clowdy:existing-composer:<chatId>`. The test updates an unopened space when the draft comes and goes.
- Inactive ancestors needed to indent a real row are included with `context: true`. They are clickable rows and they are not in `total` or `unreadTotal`. A cycle is walked once.
- Archived chats stay in the map (the snapshot includes archived ancestors) and are dropped when rows are built. `busyBelow` still walks them, so a working descendant keeps the ancestor from looking unread. The test only checks those two flags.
- A blocked run between a chat and a working sub-agent is a context row. When that middle run finishes, the worker's depth shrinks. The same test covers the missing-parent reparent for a run whose parent node is gone.

`total` counts working rows. `unreadTotal` counts unread rows. `status` is `loading` until the first snapshot, then `unavailable` when the daemon omitted `activity`, when `resyncing` is set, or when `RootStore.syncStatus` is not `connected`. Otherwise `ready`.

Reconnect (`RootStore.handleFeedStatus`, `#refreshActivity`):

- The feed reports `reconnecting` and the indicator becomes `unavailable` immediately. Counts are not presented as live. The connection banner waits `BANNER_DELAY_MS` (3 s). Activity does not.
- On `connected`, the store refetches `GET /v1/snapshot`, applies events that arrived during the fetch, and stays `unavailable` until the feed cursor reaches the snapshot cursor when the snapshot is ahead.
- A snapshot read that throws retries after `RESYNC_RETRY_MS` (2 s). A second disconnect cancels the in-flight refresh. Tests: "reconciles reconnect events…", "retries activity after a second disconnect…", "restarts the replay barrier…".
- HTTP 410, or a cursor ahead of the log, is `resync`: every open space snapshot is loaded again, then the feed resumes. `HttpTransport` treats a silent feed as dead after `FEED_IDLE_MS` (30 s), twice the daemon heartbeat of 15 s (`HEARTBEAT_MS` in `sse.ts`). Backoff starts at `RECONNECT_MIN_MS` (500) and caps at `RECONNECT_MAX_MS` (10 s).

`activity.open(projectId, chatId, runId)` selects the space, closes Settings, opens the chat, and opens the run when `runId` is set. Chat rows omit `runId`. Sub-agent rows set it. The test "opens an agent in its space and leaves settings" expects the selected space, settings closed, `chatId`, and `runId`.

Seen marks are per space in `localStorage` at `clowdy:ui:<projectId>:chat-completions` (`UiStore`). The value is `{ since, seen }`. The first time a space has no `since`, `since` is `Date.now()` and existing successes count as already seen. A new `finishedAt` after a mark is unread again. Opening the succeeded chat marks it seen only when the document is visible and focused, Settings is closed, the side panel is not expanded over the chat, and a sub-agent run is not what is open (`features/agents/Screen.tsx`). The broom calls `markSeen` without opening the chat.

The window does not load `ProjectState` for a space just to compute activity. Engine icons fall back to a loaded space when an older snapshot omitted `engine`. The test "uses a loaded space provider… without opening the space for activity" records that.

## Relevant files and modules

- `apps/daemon/src/domain/snapshots.ts` — `activitySnapshot`
- `apps/daemon/test/projects.test.ts` — compact shape and archived ancestors
- `packages/protocol/src/events.ts` — `ActivitySnapshot`
- `packages/protocol/src/domain.ts` — `shownRunStatus`, terminal statuses
- `apps/desktop/src/renderer/stores/ActivityStore.ts` — rows, `total`, `unreadTotal`, `status`
- `apps/desktop/src/renderer/stores/ActivityStore.test.ts` — the rules above
- `apps/desktop/src/renderer/stores/RootStore.ts` — snapshot, feed, `#refreshActivity`, `open`
- `apps/desktop/src/renderer/stores/UiStore.ts` — `hasUnreadCompletion`, `markCompletionSeen`
- `apps/desktop/src/renderer/features/chats/existingChatJournal.ts` — drafts
- `apps/desktop/src/renderer/daemon/httpTransport.ts` — reconnect and idle
- `apps/daemon/src/http/sse.ts` — global feed, 15 s heartbeat

## Constraints

- Unread and draft suppression are this installation's `localStorage`, not the daemon. A second machine, or a main-process client that cannot read that storage, will not match the title band.
- Seen state is keyed by project id. A remote daemon has different ids, so its marks do not collide with the local daemon's. They still live on this computer.
- The global badge and the space dots disagree on thread completions. The dots use `space.unread`. The badge uses `unreadTotal`, root chats only. Copy the badge if the icon is the global indicator.
- Queued, blocked, and question-waiting runs do not light the badge. A blocked run is only a context row when a descendant is working. No test in `ActivityStore.test.ts` names `awaitingUser` or `queued`. The predicate is the source of that claim.
- During reconnect the honest state is `unavailable`, not the last counts.

## Sources

- Source and tests at `2b2358b9`, read 2026-12-01.
- Renderer activity tests executed the same day: 42 passed, including this store. See the index for the command.

## Open questions

- Should a tray copy the badge gap for questions, queue, and blocked runs, or is that gap something `CLO-433` is allowed to close? Not decided.
- How large the compact snapshot gets with many chats. The query is bounded by visible chats and active child runs. No size was measured.

## Assumptions and limits

- `projects.test.ts` was not executed in this pass.
- No live daemon was queried. The SQL and the two daemon tests are the evidence for the snapshot shape.
