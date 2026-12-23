# Client State Sync Research

## Question and scope

How does Clowdy currently sync mutable chat state (such as `chat.queue`) between the daemon and Desktop/Web clients, and what is required to sync **chat read/unread state**, **composer drafts** (existing-chat and new-chat), and **sidebar worktree/chat ordering** across Desktop and Web?

This research covers the protocol (`packages/protocol`), daemon (`apps/daemon`), shared client stores and features (`packages/app`), and Web client (`apps/web`) in the `kachurun/devices` worktree. No code was modified and no tasks were created.

---

## Summary

1. **Daemon-synced chat state (`chat.queue`, etc.)** flows from idempotent `POST /v1/commands` over `InteractiveSocket` (`#foreground`) -> daemon `executeCommandAsync` / `saveChat` (`chats` SQLite table) -> `owner_scoped = 1` `chat.upserted` events over `InteractiveSocket` (`#background`) or HTTP SSE -> `ActivityStore` and `ProjectState` on Desktop and Web (via `BackendDaemonTunnel` for enrolled peers).
2. **Unread / read state** is split: the daemon generates `Chat.completion` and `Chat.intermediateReply` tokens (`ChatCompletions`, `driver.ts`), while `ProjectUi` (`UiStore.ts`) stores `#seenGenerations`, `#arrivedGenerations`, `#knownGenerations`, `#chatCompletionsSince`, and `#seenChatCompletions` only in `window.localStorage`. On Web (`cloudOnly: true`), UI callers also pass `root.activity.chatCompletions` (`false`) instead of the peer daemon's flag, causing `AgentList` and `Screen` to fall back to legacy `run.finishedAt` tracking.
3. **Composer drafts** live in two `localStorage`-backed client systems: `existingChatJournal.ts` (for `chatId` and `question:<id>` keys) and `NewChatDrafts.ts` (for `@new-chat:<projectId>:<draftId>`). Attachments (`DraftFile`) are uploaded immediately to the target daemon (`AttachmentsService`, 24h stale sweep) so only `Attachment` metadata is persisted locally alongside `ComposerDoc`, reply quotes, and crash-recovery records (`PendingSend`, `operation`, `pendingQueueEdit`).
4. **Sidebar worktree & chat ordering** (`worktreeOrder`, `worktreeCreations`, `worktreeMoves`, `collapsedWorktrees`, `chatOrder`, etc.) is stored only in `localStorage` under `clowdy:ui:${uiProjectId}`. For the same machine daemon, `folderId`, `folder.path`, `chatId`, and `@worktree:<folderId>:<path>` keys match between Desktop and Web, but `uiProjectId` differs (`prj_...` on Desktop vs. `keyOf(choice)` on Web).
5. **Cloud / Backend vs. Daemon boundary**: In `apps/web` (`cloudOnly: true`), Spaces, organizations, tasks, and the machine directory come from the Cloud Backend, while **all chats, runs, worktrees, and `ActivityStore` feeds** come from enrolled machine daemons via `BackendDaemonTunnel` (`/v1/machines/:machineId/daemon/v1/*`). The Cloud Backend's `machine_chats` table stores only attribution/status metadata; when a machine daemon is offline, the tunnel returns `409` and Web renders `<Unreachable>`.

---

## Topic pages

- [chat-sync-and-permissions.md](./chat-sync-and-permissions.md) — End-to-end `chat.queue` & mutable chat sync, `InteractiveSocket`, `ActorContext` (`owner` vs `memberActor`, `actorKey`, `owner_scoped` events), and tunnel/route allowlists.
- [unread-read-state.md](./unread-read-state.md) — `Chat.completion` & `intermediateReply` lifecycle, `UiStore` / `ActivityStore` unread tracking, Desktop vs Web (`cloudOnly`) divergence, and per-actor daemon constraints.
- [composer-drafts.md](./composer-drafts.md) — `existingChatJournal` & `NewChatDrafts` schemas, `draftStorage`, `composerFiles` / `AttachmentsService` 24h sweep, `composerQuotes`, `composerAnnotations`, and `AgentList` / `ActivityStore` integration.
- [worktree-order.md](./worktree-order.md) — `worktreeOrder`, `worktreeCreations`, `worktreeMoves`, `collapsedWorktrees`, `chatOrder`, `@worktree:<folderId>:<path>` key normalization, and `uiProjectId` differences.
- [cloud-daemon-boundary.md](./cloud-daemon-boundary.md) — `apps/web` data sources, `BackendDaemonTunnel` / `TunnelSocketBridge`, `machine_chats` limits, and offline machine behavior (`409` / `<Unreachable>`).

---

## Key architectural constraints

- **Per-actor isolation (`ActorContext`)**: Even in shared team Spaces, chats and `owner_scoped` events are strictly isolated by `(owner_backend_id, owner_user_id)` / `actorKey(actor)` (`'owner'` locally and for tunnelled machine owners; `"${backendId}\0${userId}"` for members). Per-user synced state on a daemon should follow `viewed_files` (`actor_key`), not columns on `chats`.
- **Whole-entity `chat.upserted` & `events` log**: `ProjectState` replaces the full `Chat` on `chat.upserted`, and every `Store.emit` appends to `events` (subject to `floorCursor()` pruning). High-frequency or per-actor state (like keystroke-level drafts) should not piggyback on `chat.upserted` or flood `events`.
- **Tunnel & WebSocket allowlists**: Any new daemon command, HTTP route, or event type must be registered in `packages/protocol/src/commands.ts`, `apps/daemon/src/http/interactive-socket.ts` (`INTERACTIVE_ROUTES`), `packages/protocol/src/backendWorkspace.ts` (`classifyBackendWorkspaceRoute` / `BODIES`), and `apps/daemon/src/store.ts` (`resolveEventOwner`).
- **Offline vs. privacy boundary**: State on the machine daemon is unreachable (`409`) when the machine sleeps, whereas state on the Cloud Backend is available offline but places user-authored text (drafts) in the Cloud DB and does not cover local-only Desktop projects.
- **Portable vs. machine/device-local data**: `PendingSend`, `operation`, `pendingQueueEdit`, `annotationCaptures`, and uploading `DraftFile`s with `File` handles are device-local recovery state; `NewChatDraft`s and `worktreeOrder` are tied to machine-specific `daemonId`, `folderId`, and filesystem paths.

---

## Open questions for Grill

1. **Where each state category lives**: Should read state, drafts, and worktree/chat order live on the **machine daemon** (alongside `chats` and `viewed_files`, supporting local-only Desktop projects and keeping prompts off Cloud DB) or on the **Cloud Backend** (available when a machine daemon is offline), or a split?
2. **Read state semantics**:
   - Should daemon-persisted read state store `#seenGenerations` (`completion.id` and `intermediateReply.id`) per `(chat_id, actor_key)`?
   - How should initial read state behave on a brand-new client vs. existing `#chatCompletionsSince`, and should `Screen.tsx` / `ActivityStore` sync `intermediateReply` seen marks and suppress duplicate live notifications across devices?
3. **Drafts scope & conflict handling**:
   - Should sync cover only existing-chat drafts (`chatId`), or also `NewChatDrafts` (despite machine-local `daemonId`/`folderId`/`workspace.path` and `taskId` coupling)?
   - Which fields sync (`doc`, uploaded `Attachment` refs, `reply`, model overrides) vs. stay local (`PendingSend`/`operation` recovery, `pendingQueueEdit`, `sessionHandoff`, `annotationEdit`/`annotationCaptures`, failed uploads)?
   - What conflict rule applies when Desktop and Web edit the same draft (e.g., debounced LWW with revision/timestamp, and how to avoid disrupting an actively focused editor)?
   - Should `AttachmentsService`'s 24-hour `STALE_AFTER_MS` sweep exempt or extend attachments referenced by synced drafts?
4. **Worktree & chat ordering**:
   - Should `worktreeOrder` and `chatOrder` sync per `(actor_key, project/space)` on the daemon, and should `collapsedWorktrees`, `collapsedFolders`, `expandedChats`, `groupByFolder`, and `groupByWorktree` sync or stay device-local?
   - How should concurrent `placeNewWorktree` / manual reorders merge (e.g., merging `worktreeCreations` + `worktreeMoves` vs. LWW)?
5. **Backwards compatibility**: How should clients behave when connected to older enrolled peer daemons that lack the new sync endpoints/events (fallback to `localStorage` + fixing the `cloudOnly` `chatCompletions` flag)?

---

## Assumptions and limits

- All findings are derived from static code inspection of `packages/protocol`, `apps/daemon`, `packages/app`, and `apps/web` in the current worktree; no tests, builds, or live Desktop/Web sessions were executed.
- The Cloud Backend server implementation (`apps/daemon/src/backend/server.ts` and `tunnel.ts`) was inspected for tunnel/DB boundaries; browser-side auth outside `apps/web/src/WebWorkspace.tsx` and `App.tsx` was not exhaustively traced.
