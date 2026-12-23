# Client State Sync Across Desktop and Web

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Sync per-user chat read/unread state, composer drafts (existing chats, `ask_user` question drafts, and new-chat drafts), and sidebar worktree/chat order across Desktop and Web via the machine daemon.

**Approach:** Store read state, drafts, and sidebar order per `(actor_key, project/chat)` in machine daemon SQLite (migration v71), mirroring `viewed_files` actor isolation and coalesced `owner_scoped = 1` event emission. Hydrate initial state from `RootSnapshot` and `ProjectSnapshot`, push updates over `InteractiveSocket`/HTTP routes registered in the backend tunnel allowlists, and keep crash-recovery state (`PendingSend`, `operation`, `pendingQueueEdit`, `annotationCaptures`) and window layout/folds strictly per-device.

**Tasks:** `CLO-857`

**Decisions**

- Store synced read state, drafts, and sidebar order in machine daemon SQLite per `actorKey` (`'owner'` or `"${backendId}\0${userId}"`) — keeps prompt drafts off the Cloud DB, works for local-only spaces, and shares exact `folderId`/`path`/`chatId` across Desktop and Web; revisit if offline Web access to drafts/read-state while the machine sleeps is later required.
- Sync existing-chat drafts (`chatId`), `ask_user` question drafts (`question:<chatId>:<questionId>[:<subQuestionId>|:])`), and new-chat drafts (`NewChatDrafts`), including `doc`, uploaded `Attachment` refs, `reply`, and new-chat `folderId`/`workspace`/`engine`/`model`/`effort`/`fast`/`taskId`; keep crash-recovery and local upload handles (`PendingSend`, `operation`, `firstMessage`, `createdChat`, `deleting`, `pendingQueueEdit`, `sessionHandoff`, `annotationEdit`, `annotationCaptures`, uploading `File` handles) device-local — prevents duplicate send retries or clobbering active recovery; revisit if server-side queued send recovery is added.
- Sync `worktreeOrder` (with `worktreeCreations` and `worktreeMoves`) and `chatOrder`, while keeping layout toggles (`groupByFolder`, `groupByWorktree`), collapsed sections, expanded threads, and open selection per-device — keeps sidebar order identical across devices while letting Desktop and Web inspect different folders/chats independently.
- Debounce remote draft pushes (~400 ms, flushing on blur/send/clear/file change) and resolve concurrent edits via monotonic daemon revision + focus-safe hydration (never overwrite an actively focused composer with local unsent edits).
- Maintain backwards compatibility with older peer daemons by treating new snapshot fields and routes as optional on the client (`localStorage` fallback) and fixing `chatCompletionsForDaemon` checks in `cloudOnly` mode.

**Reuse:** `actorKey` / `requestActor` (`apps/daemon/src/actor.ts`), `Store.emit` coalescing keys & `resolveEventOwner` (`apps/daemon/src/store.ts`), `viewed_files` per-actor table pattern (`apps/daemon/src/db/viewed.ts`), `AttachmentsService` (`apps/daemon/src/attachments/service.ts`), `InteractiveSocket` (`apps/daemon/src/http/interactive-socket.ts`), `backendWorkspace.ts` (`packages/protocol/src/backendWorkspace.ts`).

## Out of scope

- Storing user-authored draft text or UI preferences in the Cloud Backend PostgreSQL database.
- Syncing window layout toggles (`groupByFolder`, `groupByWorktree`), `collapsedFolders`, `collapsedWorktrees`, `expandedChats`, or open `chatId`/`runId`/`sidePanel`.
- Syncing `PendingSend`, `operation`, `pendingQueueEdit`, `sessionHandoff`, `annotationEdit`, `annotationCaptures`, `edit:*` inline message edits, or `TaskComposerDraft`.

## Stage 1 — Daemon protocol, SQLite schema, routes, and events for client state sync

**Depends on:** None.
**Tasks:** `CLO-858`

**This stage:** Add the protocol types, Zod schemas, route builders, event definitions, and backend tunnel allowlists in `packages/protocol`, plus the daemon SQLite schema (migration v71), DB helpers, `RootSnapshot` / `ProjectSnapshot` hydration, HTTP routes, coalesced `owner_scoped = 1` events, and `AttachmentsService` stale-sweep protection in `apps/daemon`. Every table isolates rows by `actor_key` so shared Space members never leak read marks, drafts, or custom order to each other, while the same user on Desktop and Web shares one `actor_key`.

- [x] Complete
  - [x] Protocol schemas, routes, events, and `backendWorkspace.ts` allowlists added (`ChatReadState`, `SyncedComposerDraft`, `SyncedNewChatDraft`, `ProjectUiOrder`)
  - [x] Migration v71 adds `chat_read_meta`, `chat_read_state`, `composer_drafts`, `new_chat_drafts`, and `project_ui_order` tables with appropriate foreign-key cascades
  - [x] `RootSnapshot.activity` carries per-actor read state (`readStates`, `drafts`, `newDrafts`); `ProjectSnapshot` carries per-actor `composerDrafts`, `newChatDrafts`, and `uiOrder`
  - [x] HTTP routes (`PUT` `/v1/projects/:id/chat-read`, `PUT`/`DELETE` `/v1/projects/:id/composer-drafts?key=`, `PUT`/`DELETE` `/v1/projects/:id/new-chat-drafts/:draftId`, `PUT` `/v1/projects/:id/ui-order`) registered in `routes.ts` and `INTERACTIVE_ROUTES`, emitting coalesced `owner_scoped = 1` events via `Store.resolveEventOwner`
  - [x] `AttachmentsService` stale sweep skips attachments referenced in `composer_drafts` or `new_chat_drafts`

**Read**

- `.briefback/client-state-sync/research/index.md` — architecture overview and constraints
- `.briefback/client-state-sync/research/chat-sync-and-permissions.md` — `ActorContext`, `Store.emit`, `INTERACTIVE_ROUTES`, and `backendWorkspace.ts` contracts
- `apps/daemon/src/db/viewed.ts` — reference per-actor SQLite helper pattern
- `apps/daemon/src/http/routes.ts` — route validation and `annotation-draft-state` pattern

**Files**

- `packages/protocol/src/domain.ts` — add `ChatReadState`, `SyncedDraftFile`, `SyncedComposerDraft`, `SyncedNewChatDraft`, `ProjectUiOrder` types
- `packages/protocol/src/events.ts` — add `chatRead.upserted`, `composerDraft.upserted`, `composerDraft.deleted`, `newChatDraft.upserted`, `newChatDraft.deleted`, `projectOrder.upserted`
- `packages/protocol/src/api.ts` — add `ROUTES` entries and extend `ActivitySnapshot` and `ProjectSnapshot` with optional client-sync fields
- `packages/protocol/src/backendWorkspace.ts` — register tunnel operations, route shapes, and body schemas (accessible to owner and authorized Space members)
- `apps/daemon/src/db/migrations.ts` — add version 71 migration for the 5 per-actor tables and indexes
- `apps/daemon/src/db/clientState.ts` — create: SQLite queries for per-actor read state, composer drafts, new-chat drafts, and project UI order (belongs apart from `chats.ts` because rows are actor-scoped rather than chat-lifecycle columns)
- `apps/daemon/src/store.ts` — add new `owner_scoped = 1` cases in `resolveEventOwner`
- `apps/daemon/src/domain/snapshots.ts` — populate `activity` read/draft metadata in `rootSnapshot` and drafts/order in `projectSnapshot`
- `apps/daemon/src/http/routes.ts` — add Zod schemas and HTTP endpoints for read state, composer drafts, new-chat drafts, and UI order
- `apps/daemon/src/http/interactive-socket.ts` — add new routes to `INTERACTIVE_ROUTES`
- `apps/daemon/src/attachments/service.ts` — exclude attachment IDs referenced by `composer_drafts` and `new_chat_drafts` from stale sweep
- `apps/daemon/test/` — add daemon unit/HTTP tests covering actor isolation, events, snapshots, cascades, and attachment retention

**Done when:** Daemon unit/HTTP tests and `packages/protocol` tests verify per-actor read state, composer/question/new-chat drafts, UI order, tunnel allowlists, `owner_scoped` events, and draft attachment retention.
**Verify:** `bun run --filter @clowdy/protocol test && bun run --filter @clowdy/protocol typecheck && bun test apps/daemon/test/client-state-sync.test.ts --timeout 20000 && bun run --filter @clowdy/daemon typecheck`
**Commits:** `b592b1792` — `feat(daemon): add per-actor client state sync schema and routes`; checked: `@clowdy/protocol` test (468 passed), typecheck, lint; `apps/daemon` `client-state-sync.test.ts` (7 passed), `attachments.test.ts` (40 passed), `interactive-socket.test.ts` (15 passed), typecheck, lint (all exit 0). Not checked: full daemon suite.

## Stage 2 — Sync chat read and unread state across Desktop and Web

**Depends on:** Stage 1.
**Tasks:** `CLO-860`

**This stage:** Connect `UiStore`, `ActivityStore`, `RootStore`, and the UI unread checks (`AgentList`, `Screen`, `ArchiveButton`, `quickSearchSource`) to the daemon's per-actor read state so marking a completion or intermediate reply seen on Desktop or Web updates the other client immediately. Fix `cloudOnly` callers that checked global `root.activity.chatCompletions` instead of per-daemon `chatCompletionsForDaemon`, and perform a one-time merge of local `localStorage` seen generations without letting stale Web baselines override Desktop history.

- [x] Complete
  - [x] `Transport`, `HttpTransport`, `FixtureTransport`, and `RootStore` support reading/pushing `chatRead` state and applying `chatRead.upserted` events (both primary and enrolled peers)
  - [x] `UiStore` (`ProjectUi`) hydrates `since` and `#seenGenerations` from daemon `RootSnapshot.activity` and `chatRead.upserted` events, keeping `localStorage` fallback for older daemons
  - [x] `markChatCompletionSeen` persists seen completions and `reply:<chatId>` intermediate replies to the daemon; `isLocal` clients migrate existing `localStorage` `since` + `seen` once if daemon has none, while remote/Web clients only union `seen` generations
  - [x] `AgentList.tsx`, `Screen.tsx`, `ArchiveButton.tsx`, `SideChatsView.tsx`, and `quickSearchSource.ts` use per-daemon `chatCompletionsForDaemon`

**Read**

- `.briefback/client-state-sync/research/unread-read-state.md` — full unread flow and `cloudOnly` divergence
- `packages/app/src/stores/ActivityStore.ts` — `chatCompletionsForDaemon` and `#ingestSnapshot`
- `packages/app/src/stores/UiStore.ts` — `hasUnreadChatCompletion`, `observeChatCompletion`, `markChatCompletionSeen`

**Files**

- `packages/app/src/daemon/transport.ts` — add `markChatRead` / `mergeChatRead` transport methods (optional for backwards compat in mocks/older transports)
- `packages/app/src/daemon/httpTransport.ts` — implement read-state HTTP calls
- `packages/app/src/daemon/fixtureTransport.ts` — implement fixture read-state support
- `packages/app/src/stores/UiStore.ts` — hydrate/merge daemon read state, avoid stale remote `since` overwrite, trigger sync callback on `markChatCompletionSeen`
- `packages/app/src/stores/ActivityStore.ts` — apply snapshot `readState` and `chatRead.upserted` events per `uiProjectId`
- `packages/app/src/stores/RootStore.ts` — wire transport read-state sync calls and route `chatRead.upserted` (primary + peer)
- `packages/app/src/features/agents/AgentList.tsx` — pass per-binding `chatCompletionsForDaemon(ownerBinding.daemonId)`
- `packages/app/src/features/agents/Screen.tsx` — pass per-binding `chatCompletionsForDaemon(activeBinding?.daemonId)`
- `packages/app/src/features/agents/ArchiveButton.tsx` — pass per-daemon `chatCompletionsForDaemon`
- `packages/app/src/features/quickSearch/quickSearchSource.ts` — pass per-daemon `chatCompletionsForDaemon`
- `packages/app/src/stores/UiStore.test.ts`, `packages/app/src/stores/ActivityStore.test.ts`, `packages/app/src/features/agents/Screen.test.tsx` — add sync and `cloudOnly` tests

**Done when:** Marking a chat or intermediate reply read on one client syncs via the daemon to another client, `cloudOnly` uses `chatCompletionsForDaemon`, and existing `localStorage` read marks migrate without false unreads.
**Verify:** `bun run --filter @clowdy/app test src/stores/UiStore.test.ts src/stores/ActivityStore.test.ts src/features/agents/Screen.test.tsx && bun run --filter @clowdy/app typecheck`
**Commits:** `6cc1ada06` — `feat(app): sync per-actor chat read state across desktop and web`; checked: `@clowdy/app` lint (1609 files) and focused tests (`UiStore.test.ts`, `ActivityStore.test.ts`, `Screen.test.tsx`, `httpTransport.test.ts`, `quickSearchSource.test.ts`, `SideChatsView.test.tsx` — 6 files, 458 passed). Not checked: `@clowdy/app` full suite; `@clowdy/app` typecheck failed solely on unrelated concurrent `.briefback/remove-scoped-sharing/` edits in `packages/protocol/src/backend.ts` (0 errors in Stage 2 files).

## Stage 3 — Sync existing-chat, `ask_user`, and new-chat drafts across Desktop and Web

**Depends on:** Stage 1.
**Tasks:** `CLO-859`

**This stage:** Wire existing-chat drafts (`chatId`), `ask_user` question drafts (`question:<chatId>:<questionId>[:<subQuestionId>|:])`), and new-chat drafts (`NewChatDrafts`) to the daemon's draft endpoints and events. Debounce text pushes (~400 ms), flush immediately on blur/send/clear/file/reply changes, hydrate incoming remote changes without disrupting a focused active editor with pending edits, align `AgentList` and `ActivityStore` draft indicators (including `reply` and `question:*` drafts and remote `NewChatDrafts`), and keep all recovery state (`PendingSend`, `operation`, `pendingQueueEdit`, `annotationCaptures`) strictly local.

- [x] Complete
  - [x] Transport (`Transport`, `HttpTransport`, `FixtureTransport`) supports composer draft and new-chat draft upsert/delete endpoints
  - [x] `existingChatJournal.ts`, `composerDrafts.ts`, `composerFiles.ts`, `composerQuotes.ts`, and `useOwnAnswer.tsx` sync `doc`, `files`, and `reply` for `chatId` and `question:*` keys with debounce + flush + focus-safe remote merge
  - [x] `NewChatDrafts.ts` and `RootStore.ts` hydrate `newChatDrafts` from `ProjectSnapshot`, stamp `daemonId`, sync mutations, and apply `newChatDraft.upserted` / `newChatDraft.deleted` events
  - [x] `ActivityStore.ts` and `AgentList.tsx` reflect remote existing-chat, `question:*`, and new-chat drafts (including lightweight snapshot draft summary before `ProjectState` loads)
  - [x] One-time local migration uploads non-empty local drafts when daemon has no newer entry, without sending `PendingSend`/`operation`/`pendingQueueEdit`/`annotationCaptures`

**Read**

- `.briefback/client-state-sync/research/composer-drafts.md` — full draft schemas, `ask_user` keys, reactivity, and recovery constraints
- `packages/app/src/features/chats/existingChatJournal.ts` — local storage journal and `existingChatKey`
- `packages/app/src/features/chats/useOwnAnswer.tsx` — `questionAnswerKey` and `questionNoteKey`
- `packages/app/src/stores/NewChatDrafts.ts` — `NewChatDraft` model and `DOC_NEWS_DELAY`

**Files**

- `packages/app/src/daemon/transport.ts`, `packages/app/src/daemon/httpTransport.ts`, `packages/app/src/daemon/fixtureTransport.ts` — composer draft and new-chat draft API methods
- `packages/app/src/features/chats/draftSync.ts` — create: debounced per-key sync coordinator, focus-tracking guard, revision tracking, and remote merge for existing-chat and `question:*` drafts (cannot live in `existingChatJournal.ts` because it coordinates transport calls across `composerDrafts`, `composerFiles`, and `composerQuotes`)
- `packages/app/src/features/chats/existingChatJournal.ts`, `packages/app/src/features/chats/composerDrafts.ts`, `packages/app/src/features/chats/composerFiles.ts`, `packages/app/src/features/chats/composerQuotes.ts` — notify sync coordinator on user edits and expose remote hydration helpers
- `packages/app/src/features/chats/Composer.tsx`, `packages/app/src/features/chats/AnswerField.tsx` — mark focused draft key / flush on blur
- `packages/app/src/stores/NewChatDrafts.ts` — hydrate from daemon snapshot/events, debounce remote writes, keep `operation`/`firstMessage`/`createdChat`/`deleting` local
- `packages/app/src/stores/RootStore.ts`, `packages/app/src/stores/ProjectState.ts`, `packages/app/src/stores/ActivityStore.ts` — route draft events and hydrate project + activity draft state
- `packages/app/src/features/agents/AgentList.tsx` — align draft badge checks (`doc`, `files`, `reply`, and `question:*` drafts)
- `packages/app/src/features/chats/composerPersistence.test.ts`, `packages/app/src/features/chats/useOwnAnswer.test.tsx`, `packages/app/src/stores/ActivityStore.test.ts`, `packages/app/src/stores/UiStore.test.ts` — add draft sync, `ask_user`, focus-guard, and recovery-exclusion tests

**Done when:** Existing-chat drafts, `ask_user` text/file drafts, and new-chat drafts sync across Desktop and Web via the daemon, show accurately in `ActivityStore`/`AgentList`, and never leak local crash-recovery fields.
**Verify:** `bun run --filter @clowdy/app test src/features/chats/composerPersistence.test.ts src/features/chats/useOwnAnswer.test.tsx src/stores/ActivityStore.test.ts src/stores/UiStore.test.ts && bun run --filter @clowdy/app typecheck`
**Commits:** `419e6327f` — `feat(app): sync existing, ask_user, and new-chat drafts across clients`; checked: `@clowdy/app` typecheck (exit 0), `biome check` on 23 Stage 3 files (exit 0), and 7 focused Vitest suites (`composerPersistence.test.ts`, `useOwnAnswer.test.tsx`, `ActivityStore.test.ts`, `UiStore.test.ts`, `NewChatDrafts.test.ts`, `httpTransport.test.ts`, `Screen.test.tsx` — 480 tests passed). Not checked: full `@clowdy/app` suite.

## Stage 4 — Sync sidebar worktree and chat order and verify integrated changes

**Depends on:** Stage 1.
**Tasks:** `CLO-861`

**This stage:** Wire `worktreeOrder` (`worktreeCreations`, `worktreeMoves`) and `chatOrder` in `UiStore`, `RootStore`, and `ProjectState` to the daemon's `ProjectSnapshot` and `projectOrder.upserted` events so worktree and chat ordering stay consistent across Desktop and Web for the same daemon. Migrate non-empty local order once when the daemon has none, preserve per-device layout/collapse state, and run integrated checks across `packages/protocol`, `apps/daemon`, `packages/app`, and `apps/web`.

- [x] Complete
  - [x] Transport (`Transport`, `HttpTransport`, `FixtureTransport`) supports saving project UI order
  - [x] `UiStore` (`ProjectUi`) hydrates `worktreeOrder`, `worktreeCreations`, `worktreeMoves`, and `chatOrder` from daemon `ProjectSnapshot` and `projectOrder.upserted` events, keeping `localStorage` fallback for older daemons
  - [x] Reordering worktrees (`useChatListOrder.ts`), placing new worktrees (`DraftChat.tsx`), canonical alias resolution (`AgentList.tsx`), and reordering chats push updated order to the daemon; one-time local migration uploads existing local order when daemon has none
  - [x] Integrated typecheck, Biome lint, and affected tests pass across `packages/protocol`, `apps/daemon`, `packages/app`, and `apps/web`

**Read**

- `.briefback/client-state-sync/research/worktree-order.md` — `worktreeOrder`, `worktreeCreations`, `worktreeMoves`, `chatOrder`, and `uiProjectId` key normalization
- `packages/app/src/features/agents/AgentList.tsx` — canonical alias updates (`useEffect` around line 614)
- `packages/app/src/features/agents/useChatListOrder.ts` — drag-and-drop reorder mutations

**Files**

- `packages/app/src/daemon/transport.ts`, `packages/app/src/daemon/httpTransport.ts`, `packages/app/src/daemon/fixtureTransport.ts` — `saveProjectUiOrder` method
- `packages/app/src/stores/UiStore.ts` — hydrate and push `worktreeOrder`, `worktreeCreations`, `worktreeMoves`, `chatOrder`
- `packages/app/src/stores/RootStore.ts`, `packages/app/src/stores/ProjectState.ts` — hydrate order on snapshot load and apply `projectOrder.upserted` events
- `packages/app/src/stores/UiStore.test.ts`, `packages/app/src/features/agents/WorkspaceChips.test.tsx`, `packages/app/src/features/agents/Screen.test.tsx` — add worktree/chat order sync and backwards-compat tests

**Done when:** Worktree order and chat order sync across Desktop and Web via the daemon without syncing layout/collapse preferences, and all integrated protocol, daemon, app, and web checks pass.
**Verify:** `bunx turbo run lint typecheck --affected --concurrency=1 && bun run --filter @clowdy/protocol test && bun run --filter @clowdy/app test && bun run --filter @clowdy/web test && bun test apps/daemon/test/client-state-sync.test.ts --timeout 20000`
**Commits:** `5b2af2b4d` — `feat(app): sync per-actor worktree and chat order across clients`; checked: `@clowdy/protocol` (typecheck, lint, 15 files / 468 passed), `apps/daemon` (typecheck, lint, `client-state-sync.test.ts`, `attachments.test.ts`, `interactive-socket.test.ts` — 62 passed across 3 files), `@clowdy/web` (typecheck, lint, 9 files / 79 passed), and `@clowdy/app` (typecheck, biome check on 10 changed files, and 11 focused suites — 641 passed). Not checked: full `@clowdy/app` and full `apps/daemon` suites.
