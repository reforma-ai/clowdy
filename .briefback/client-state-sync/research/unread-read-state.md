# Unread and Read State for Chats

## Summary

Chat unread state in Clowdy is driven by daemon-generated readiness tokens (`Chat.completion` and `Chat.intermediateReply`) combined with client-only read tracking persisted in `localStorage` by `ProjectUi`. The daemon decides *when* a chat has a new completion or intermediate reply, while each client decides *whether* it is unread using `#seenGenerations`, `#arrivedGenerations`, `#knownGenerations`, `#chatCompletionsSince`, and `#seenChatCompletions`. Because read state is never stored on the daemon, it does not sync between Desktop and Web (`cloudOnly`) or across devices, and a mismatch between `ActivityStore.#chatCompletionsFor` and `root.activity.chatCompletions` causes `AgentList` and `Screen` on Web to fall back to legacy run-timestamp tracking while `ActivityStore` uses generation IDs. Moving read state to the daemon requires per-actor storage keyed by `actorKey(actor)` (similar to `viewed_files`), actor-scoped snapshot/SSE delivery, and idempotent generation-based acknowledgements for offline/reconnection resilience.

## How it works

### 1. Daemon generation of `completion` and `intermediateReply`

In `packages/protocol/src/domain.ts`, `Chat` carries two optional `ChatCompletion` objects (`{ id: string; at: number; runId: RunId; legacyFinishedAt?: number }`):
- `completion`: the durable readiness generation produced when a chat and all of its descendant work are idle.
- `intermediateReply`: the latest reply produced while descendant sub-agents or threads are still running.

On the daemon (`apps/daemon/src/runs/completion.ts`), `ChatCompletions` hooks `store.beforeCommit` (`changed(events)`) and `store.activitySettled` (`schedule()`):
1. **Invalidating `intermediate_reply`**: When a `stream.truncated` event or a user `stream.item` without `from` commits on a chat's orchestrator run (`!run.parentRunId`), `ChatCompletions.changed` clears `intermediate_reply = NULL` and emits `chat.upserted`.
2. **Invalidating `completion`**: When any non-terminal `run.upserted`, non-empty `chat.queue`, or `queued`/`running` `workflow.run.upserted` commits, `ChatCompletions.changed` walks up `parentChatId` ancestors and sets `completion = NULL, completion_pending = 1, completion_legacy_pending = 0`, emitting `chat.upserted` if `completion` was previously set.
3. **Settling `completion`**: After commit (`schedule()` -> `settle()`), `ChatCompletions` checks every non-archived chat with `completion_pending = 1`. Using `ready(chat)`, it verifies that the chat's orchestrator run has `status === 'succeeded'` and that the chat plus all non-archived `listChatDescendants` have terminal runs, empty queues, no `queuePaused`, no steer in flight, no `autopilot_pending = 1`, no `queued`/`running` or pending-notice workflow runs, and no pending `thread_notices`. Once ready, it writes a new `completion` (`{ id: crypto.randomUUID(), at: Date.now(), runId }`, plus `legacyFinishedAt` if migrated from `completion_legacy_pending = 1`), clears `intermediate_reply = NULL`, resets `completion_pending = 0`, and emits `chat.upserted`.
4. **Writing `intermediateReply`**: In `apps/daemon/src/runs/driver.ts`, when an orchestrator finishes a turn while non-archived descendant runs or child threads are still active, it writes `intermediate_reply = { id: crypto.randomUUID(), at: Date.now(), runId: run.id }` to `chats` and emits `chat.upserted`.

Both `rootSnapshot` (`activitySnapshot` in `apps/daemon/src/domain/snapshots.ts`, which sets `chatCompletions: true`) and `projectSnapshot` (`listChats` in `apps/daemon/src/db/chats.ts`) include `completion` and `intermediateReply`.

### 2. Client ingestion and tracking (`ActivityStore` + `ProjectUi`)

`ProjectUi` (`packages/app/src/stores/UiStore.ts`) persists read state per project in `KeyValueStorage` (`browserStorage()` -> `window.localStorage` in `packages/app/src/stores/storage.ts`) under `clowdy:ui:${projectId}:chat-completions` (`StoredChatCompletions`):
- `#chatCompletionsSince` (`since`): initialized to `Date.now()` when no prior record exists, preventing historical completions from appearing unread on first launch or upgrade.
- `#seenChatCompletions` (`seen: Map<RunId, number>`): legacy fallback storing `run.finishedAt` per `runId`.
- `#seenGenerations` (`generations: Map<string, string>`): maps `chat.id` (for `completion`) or `reply:${chat.id}` (for `intermediateReply`) to the last seen `completion.id`.
- `#arrivedGenerations` (`arrivals: Map<string, string>`): records generation IDs observed arriving live (or changing across snapshots) so unread detection does not depend on daemon vs. client clock alignment.
- `#knownGenerations` (`known: Map<string, string>`): remembers the last observed `completion.id` (or `''` when cleared) across restarts so `observeChatCompletion` can detect generations that arrived while the app was closed.

`ActivityStore` (`packages/app/src/stores/ActivityStore.ts`) feeds `ProjectUi` from snapshots and SSE events:
- **Snapshots (`#ingestSnapshot`)**: Calls `ui.observeChatCompletion(chat)` for non-archived chats (if `chatCompletions` is enabled) and `ui.observeChatCompletion({ id: 'reply:' + chat.id, completion: chat.intermediateReply })`. If `notificationPreferences.intermediateReply` is disabled, it immediately marks the reply seen. It also adds existing IDs to `#announcedCompletions` so snapshots do not fire notifications.
- **Events (`#applyEventToSource` on `chat.upserted`)**: When `before` existed and was unarchived and `data.chat.completion.id !== before.completion?.id` (without `legacyFinishedAt`), it calls `ui.noteChatCompletion(chat.id, completion.id)` (recording in `#arrivedGenerations` if not yet in `#seenGenerations`). When `!data.chat.completion`, it calls `clearKnownChatCompletion(chat.id)`. `intermediateReply` updates follow the same pattern under `reply:${chat.id}`.

### 3. Computing and clearing unread state

- **Computing unread (`ProjectUi.hasUnreadChatCompletion`)**:
  - When `supported` is `false`: delegates to `hasUnreadCompletion(run)` (`run?.status === 'succeeded' && run.finishedAt !== undefined && run.finishedAt > (this.#seenChatCompletions.get(run.id) ?? this.#chatCompletionsSince)`).
  - When `supported` is `true`: returns `false` if `!chat.completion` or `#seenGenerations.get(chat.id) === completion.id`; returns `true` if `#arrivedGenerations.get(chat.id) === completion.id` or `#seenGenerations.get(chat.id) !== undefined`; otherwise compares `completion.legacyFinishedAt ?? completion.at` against `Math.max(this.#chatCompletionsSince, this.#seenChatCompletions.get(completion.runId) ?? 0)`.
- **Aggregating in `ActivityStore.spaces`**:
  - Final completions are marked `unread` on `space.entries` only when the chat has no local composer draft, `!busyBelow.has(chat.id)` (no active descendants), and `!chat.parentChatId` (root chats only).
  - Intermediate replies are marked `unread` (`intermediateReply: true`) only when `notificationPreferences.intermediateReply` is enabled, `notificationPreferences.scope` allows it, `!chat.completion`, and `hasUnreadChatCompletion({ id: 'reply:' + chat.id, completion: reply }, undefined, true)` is `true`.
- **Rendering in UI**: `AgentList.tsx` (`renderRow`), `ArchiveButton.tsx` (`ArchiveChatIcon`), and `quickSearchSource.ts` call `ui.hasUnreadChatCompletion(chat, run, root.activity.chatCompletions)`. `ActivityStatus.tsx` renders unread entries from `ActivityStore.spaces` and exposes a "Mark seen" action (`activity.markSeen`).
- **Clearing unread (`ProjectUi.markChatCompletionSeen`)**:
  - `Screen.tsx` runs a `useEffect` whenever `!expanded && !settingsOpen && !run && chat` is visible and focused (`document.visibilityState === 'visible' && document.hasFocus()`, plus `focus` and `visibilitychange` listeners). It calls `ui.markChatCompletionSeen(chat, chatRun, root.activity.chatCompletions)` and, if `chat.intermediateReply` is present, `ui.markChatCompletionSeen({ id: 'reply:' + chat.id, completion: chat.intermediateReply }, undefined, true)`.
  - `ActivityStatus.tsx` calls `activity.markSeen(project.id, entry.id, entry.finishedAt, entry.completionId)`, which resolves the chat and calls `markChatCompletionSeen`.
  - `markChatCompletionSeen` updates `#seenGenerations.set(chat.id, chat.completion.id)` and deletes `chat.id` from `#arrivedGenerations` (or calls `markCompletionSeen(run)` in legacy mode), triggering a MobX reaction to write `StoredChatCompletions` to `KeyValueStorage`.

### 4. Desktop vs. Web (`cloudOnly`) persistence and divergence

- **Storage mechanism**: Both `createDesktopRoot` and `createWebRoot` (`packages/app/src/root.ts`, `apps/web/src/WebWorkspace.tsx`) instantiate `RootStore` using the default `browserStorage()` (`window.localStorage`), keyed by `clowdy:ui:${uiProjectId}:chat-completions`.
- **Project ID mapping**: `RootStore.uiProjectIdFor(projectId)` maps enrolled daemon project IDs to the local project ID on Desktop, or to the synthetic `sharedSpaces` key (`keyOf(choice)`) on Web (`cloudOnly: true`).
- **Where Desktop and Web diverge or fail to sync**:
  1. **No cross-client sync**: Read state is strictly local to each browser origin / Electron `localStorage`. Reading a chat on Desktop does not clear the unread indicator on Web or another machine, and vice versa.
  2. **Cold-start blind spot**: A new browser or cleared `localStorage` sets `#chatCompletionsSince = Date.now()`, hiding any completions that finished before the client opened.
  3. **`cloudOnly` `chatCompletions` flag mismatch**: On Web (`cloudOnly: true`), `root.transport` is `createUnavailableTransport`, so `root.activity.chatCompletions` remains `false` (only `peer.chatCompletions` on enrolled daemons is `true`). `ActivityStore` handles this via `#chatCompletionsFor(chat.id)`, but `AgentList.tsx`, `Screen.tsx`, `ArchiveButton.tsx`, and `quickSearchSource.ts` pass `root.activity.chatCompletions` (`false` on Web) to `hasUnreadChatCompletion` and `markChatCompletionSeen`. As a result, `AgentList` and `Screen` on Web fall back to legacy `run.finishedAt` tracking (`#seenChatCompletions` / `#chatCompletionsSince`) while `ActivityStore` / `ActivityStatus` use `#seenGenerations`.

## Relevant files and modules

| File | Role |
| --- | --- |
| `packages/protocol/src/domain.ts` | `Chat`, `ChatCompletion` (`completion`, `intermediateReply`) |
| `packages/protocol/src/events.ts` | `ActivityChat`, `ActivitySnapshot` (`chatCompletions`), `chat.upserted` |
| `apps/daemon/src/runs/completion.ts` | `ChatCompletions` lifecycle: invalidation on new activity and settlement when descendants are ready |
| `apps/daemon/src/runs/driver.ts` | Writes `intermediate_reply` when a parent turn ends with active descendants |
| `apps/daemon/src/db/chats.ts` | `SELECT_CHAT`, `toChat` reading `completion` and `intermediate_reply` |
| `apps/daemon/src/domain/snapshots.ts` | `rootSnapshot`, `activitySnapshot`, `projectSnapshot` |
| `apps/daemon/src/actor.ts` | `ActorContext`, `LOCAL_OWNER_ACTOR`, `memberActor`, `actorKey`, `sqlChatOwnerCondition` |
| `apps/daemon/src/backend/worker/tunnel.ts` | `actorContextOf` mapping tunnelled owner vs. member actors |
| `apps/daemon/src/store.ts` | `eventBatchAfter` filtering `owner_scoped` events by `actor` |
| `apps/daemon/src/db/viewed.ts` | Existing per-actor `viewed_files` pattern (`actor_key = actorKey(actor)`) |
| `packages/app/src/stores/UiStore.ts` | `ProjectUi` read state (`#seenGenerations`, `#arrivedGenerations`, `#knownGenerations`, `#chatCompletionsSince`, `#seenChatCompletions`) |
| `packages/app/src/stores/ActivityStore.ts` | `ActivityStore` snapshot/event ingestion, `spaces` unread computation, `markSeen` |
| `packages/app/src/stores/RootStore.ts` | `uiProjectIdFor`, `projectUi`, `cloudOnly`, enrolled peer event/snapshot routing |
| `packages/app/src/stores/storage.ts` | `browserStorage()` (`window.localStorage`) |
| `packages/app/src/root.ts` | `createDesktopRoot` and `createWebRoot` |
| `apps/web/src/WebWorkspace.tsx` | Web app entry calling `createWebRoot` |
| `packages/app/src/features/agents/Screen.tsx` | Focus/visibility `useEffect` calling `markChatCompletionSeen` |
| `packages/app/src/features/agents/AgentList.tsx` | Renders chat unread dot via `hasUnreadChatCompletion` |
| `packages/app/src/shell/ActivityStatus.tsx` | Cross-space activity menu and `activity.markSeen` action |
| `packages/app/src/features/agents/ArchiveButton.tsx` | Archived chat unread icon |
| `packages/app/src/features/quickSearch/quickSearchSource.ts` | Quick search unread status |
| `packages/app/src/features/notifications/notifyActivity.ts` | Live notification deduplication via `claimCompletion` |

## Constraints

1. **Per-actor isolation in shared Spaces (`ActorContext`)**:
   - A daemon can serve both the machine owner (`LOCAL_OWNER_ACTOR`, `actorKey = 'owner'`) and tunnelled Space members (`memberActor(backendId, userId, visibleProjectIds)`, `actorKey = "${backendId}\0${userId}"`).
   - Read state must be stored in a per-actor table keyed by `(chat_id, actor_key)` (following `viewed_files` in `apps/daemon/src/db/viewed.ts`), not as a single column on `chats`. Even though chats are currently owner-scoped (`sqlChatOwnerCondition`), per-actor keying avoids schema rewrites if shared/collaborative chats are introduced and keeps actor boundaries intact.
2. **Same user across Desktop + Web**:
   - In `apps/daemon/src/backend/worker/tunnel.ts`, `actorContextOf` resolves a tunnelled machine owner (`actor.owner === true`) to `LOCAL_OWNER_ACTOR` (`actorKey = 'owner'`), and a non-owner member to `memberActor(membership.backendId, actor.userId, ...)` (`actorKey = "${backendId}\0${userId}"`). Keying daemon read state by `actorKey(actor)` therefore naturally unifies the same user's Desktop and Web sessions.
3. **Guest / anonymous actors**:
   - `actorKey(actor)` returns `'anonymous'` whenever `!actor.owner && (!actor.backendId || !actor.userId)`. Today, anonymous actors see no chats (`sqlChatOwnerCondition` returns `'0'`). If anonymous or guest read-only access is ever added, a shared `'anonymous'` `actor_key` in SQLite would collide across all anonymous visitors; guest read state would need to remain client-local or use an ephemeral session key.
4. **Actor-scoped snapshots and SSE events**:
   - `rootSnapshot` / `activitySnapshot` and `projectSnapshot` already receive `actor: ActorContext`, so they can attach the caller's seen generation IDs per chat without leaking other actors' read state.
   - `store.eventBatchAfter` (`apps/daemon/src/store.ts`) already supports `owner_scoped = 1` with `owner_backend_id` and `owner_user_id` (`isOwnerVisible`), allowing read-state change events to be delivered only to the matching actor's open clients (Desktop + Web) without broadcasting to other users.
5. **Offline, reconnection, and out-of-order writes**:
   - Marking a chat seen while a daemon is offline or unreachable (common on Web when a machine sleeps) requires optimistic client state and queued/retried `markSeen` commands, or reconciliation on reconnect.
   - A `markSeen` command must be generation-scoped (passing `completionId` / `intermediateReplyId`, not a bare boolean) so a delayed or replayed request cannot accidentally mark a *newer* completion as seen.
6. **Multi-daemon Spaces and legacy daemons**:
   - Because each enrolled daemon owns its own SQLite database and chats, read state lives on the daemon that owns the chat; `RootStore` / `ActivityStore` still aggregates across daemons.
   - Clients must retain local `hasUnreadCompletion` fallback (and fix `root.activity.chatCompletions` vs. `chatCompletionsForDaemon` on `cloudOnly`) when connected to older daemons that do not support daemon-persisted read state.

## Open questions

1. Should `notificationPreferences.intermediateReply` remain purely client-side, or should marking a chat seen on one device also mark `intermediateReply` seen on the daemon for all devices of that actor?
2. When a user opens a chat while offline or while a tunnelled daemon is temporarily disconnected, should the client queue `markSeen(chatId, generationId)` for delivery on reconnect, or rely on `Screen.tsx`'s focus/visibility check once reconnected?
3. Should `ActivityStore.#announcedCompletions` (which prevents duplicate OS/toast notifications on snapshot reload) remain ephemeral per-client, or should daemon-persisted read state also suppress notifications on a second device for completions already seen on the first device?

## Assumptions and limits

- Based on static inspection of the `packages/app`, `packages/protocol`, `apps/web`, and `apps/daemon` source files listed above; no code was modified and no tests or runtime checks were executed.
- Assumes `apps/web` does not inject a custom `KeyValueStorage` elsewhere outside `apps/web/src/WebWorkspace.tsx` and `packages/app/src/root.ts`.
