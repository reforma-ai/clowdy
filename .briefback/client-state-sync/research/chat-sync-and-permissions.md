# Chat Sync and Permissions Research

## Summary

Mutable chat state in Clowdy—including `chat.queue`, `chat.queuePaused`, `title`, `mode`, `autopilotPolicy`, `engine`, `model`, `effort`, `fast`, `archivedAt`, `completion`, and `intermediateReply`—is owned by the daemon's SQLite database (`chats` table) and synchronized to Desktop and Web clients via whole-entity `chat.upserted` events over `InteractiveSocket` (WebSocket) or HTTP SSE. Clients never mutate `Chat` locally; they send idempotent commands (`POST /v1/commands`) to the daemon owning the chat and apply ordered `ClowdyEvent` updates (`cursor`-gated) into `ActivityStore` and `ProjectState`. Multi-user access is enforced via `ActorContext` (`owner` vs `memberActor`), which isolates chats, runs, streams, and `owner_scoped` events strictly to their creator (`owner_backend_id`, `owner_user_id`), even within shared team spaces.

---

## How it works

### 1. End-to-End Flow of `chat.queue` and Mutable Chat Fields

```text
UI (ComposerQueue / Chat UI)
  └─ perform(root, command)                     [packages/app/src/features/chats/commands.ts]
       └─ RootStore.command(input)              [packages/app/src/stores/RootStore.ts]
            └─ transportFor / daemons.transportOf(resolveDaemonId(...))
                 └─ HttpTransport.command()     [packages/app/src/daemon/httpTransport.ts]
                      └─ POST /v1/commands over InteractiveSocket (#foreground)
                           │
                           ▼
Daemon (HTTP / InteractiveSocket / Backend Tunnel)
  ├─ routes.ts / interactive-socket.ts / tunnel.ts
  └─ executeCommandAsync(services, cmd, actor)  [apps/daemon/src/commands/index.ts]
       ├─ Idempotency check: commands(actor_key, request_id)
       ├─ assertCommandAccess(services, cmd, actor)
       └─ store.tx(() => handler(...))
            ├─ chatHandlers (chat.rename, chat.setMode, chat.setAutopilot, chat.setModel,
            │   chat.setArchived, chat.promote, chat.send, chat.compact,
            │   chat.removeQueued, chat.moveQueued, chat.sendQueued)
            │   └─ ChatQueue (enqueue, compact, remove, move, sendNow, pause) / domain/chats.ts
            └─ saveChat(store, chat, owner)     [apps/daemon/src/domain/chats.ts]
                 ├─ upsertChat(store.db, ...)   [apps/daemon/src/db/chats.ts]
                 └─ store.emit(projectId, { type: 'chat.upserted', chat: current })
                      └─ Insert into `events` (owner_scoped = 1) + notify subscribers
                           │
                           ▼
Event Delivery (InteractiveSocket `#background` or HTTP SSE `/v1/events`)
  ├─ storeFeed / eventStream -> store.eventBatchAfter(cursor, projectId, limit, actor)
  ├─ Primary daemon: RootStore.handleEvent(event)
  └─ Enrolled peer / Web: RootStore.#handlePeerEvent(peer, event)
       ├─ ActivityStore.applyEvent / applyPeerEvent  [packages/app/src/stores/ActivityStore.ts]
       └─ ProjectState.applyEvent(event)             [packages/app/src/stores/ProjectState.ts]
            └─ this.chats.set(data.chat.id, data.chat)
```

#### Client Command Dispatch (Desktop, Web, and Enrolled Peers)
1. **Routing to the owning daemon**: `RootStore.command(input)` (`packages/app/src/stores/RootStore.ts`) resolves the target daemon ID via `resolveDaemonId({ projectId, chatId, runId, workspaceId })` using `#chatDaemons`, `#projectDaemons`, `#runDaemons`, and `#workspaceDaemons`.
2. **Transport**:
   - **Desktop**: Uses `HttpTransport` (`packages/app/src/daemon/httpTransport.ts`) for both the local primary daemon and any enrolled peer daemons.
   - **Web (`apps/web`)**: `WebWorkspace.tsx` boots `createWebRoot` (`packages/app/src/root.ts`), where the primary transport is `createUnavailableTransport(...)` and every connected machine is an enrolled daemon using `HttpTransport` with `isLocal: false` and `backendTunnel: true`.
3. **Wire protocol**: `HttpTransport.command` attaches a `requestId` (UUID) for idempotency and sends `POST /v1/commands` through `#foreground` (`InteractiveSocket`, lanes `['control', 'interactive']`, upgraded on `GET /v1/interactive` with subprotocol `INTERACTIVE_SUBPROTOCOL`).

#### Daemon Execution and Persistence
1. **Admission**:
   - Direct HTTP/WS: `apps/daemon/src/http/routes.ts` (`POST /v1/commands`) and `apps/daemon/src/http/interactive-socket.ts` (`INTERACTIVE_ROUTES` admits `POST /v1/commands` on `FOREGROUND` lanes).
   - Tunnelled Web / remote peers: `apps/daemon/src/backend/worker/tunnel.ts` (`openInteractiveTunnel`) validates every request through `classifyBackendWorkspaceRoute` and `isOwnerOnlyWorkspaceMutation` (`packages/protocol/src/backendWorkspace.ts`) before forwarding to `dispatch`.
2. **Idempotency & Transaction**: `executeCommand` / `executeCommandAsync` (`apps/daemon/src/commands/index.ts`) checks `store.commandResult(requestId, actorKey(actor))` in `commands(actor_key, request_id)`, runs `assertCommandAccess`, and executes the handler inside `store.tx(...)` (`settle`).
3. **Chat & Queue Mutations**:
   - Queue commands (`chat.send`, `chat.compact`, `chat.removeQueued`, `chat.moveQueued`, `chat.sendQueued`) invoke `sendMessage` (`apps/daemon/src/runs/messages.ts`) or `ChatQueue` (`apps/daemon/src/runs/queue.ts`).
   - Chat metadata commands (`chat.rename`, `chat.setMode`, `chat.setAutopilot`, `chat.setModel`, `chat.setArchived`, `chat.promote`) call `apps/daemon/src/domain/chats.ts`.
   - All of these persist via `saveChat(store, chat, owner)` -> `upsertChat(store.db, saved, owner)` (`apps/daemon/src/db/chats.ts`), which writes `title`, `mode`, `autopilot_policy`, `engine`, `model`, `effort`, `fast`, `orchestrator_run_id`, `archived_at`, `queue` (JSON), `queue_paused`, and `updated_at`, then emits `{ type: 'chat.upserted', chat: current }`.
   - Specialized columns (`folder_id`, `workspace_id`, `parent_chat_id`, `last_run`, `forked_at_seq`, `completion`, `intermediate_reply`) are updated by targeted SQL helpers (`setChatPlace`, `detachChat`, `setChatLastRun`, `setForkPoint`, and `ChatCompletions` in `apps/daemon/src/runs/completion.ts`), which also emit `chat.upserted` when client-visible state changes.

#### Event Delivery and Client Stores
1. **Snapshots & Cursor**: Clients bootstrap with `GET /v1/snapshot` (`rootSnapshot`, returning `RootSnapshot` including `ActivitySnapshot`) and `GET /v1/projects/:id/snapshot` (`projectSnapshot`, returning `ProjectSnapshot` with `chats: Chat[]`). Each snapshot carries a transactional `cursor`.
2. **Live Feed**: `HttpTransport.subscribe(cursor, onEvent, onStatus)` subscribes on `InteractiveSocket` (`#background`), backed on the daemon by `storeFeed(store, actor)` (`apps/daemon/src/http/interactive-socket.ts`). HTTP SSE (`GET /v1/events` in `apps/daemon/src/http/sse.ts`) uses the same `store.eventBatchAfter(cursor, projectId, limit, actor)`. If the requested `cursor` is older than `store.floorCursor()`, the daemon returns `410` / `resync`, triggering `RootStore.#resync` / `#resyncPeer`.
3. **Store Updates**:
   - `ProjectState.applyEvent(event)` (`packages/app/src/stores/ProjectState.ts`) ignores events with `event.cursor <= this.cursor` (or queues them while `status === 'loading'`). On `chat.upserted`, it replaces the entire entry via `this.chats.set(data.chat.id, data.chat)`. On `chat.deleted`, it deletes the chat, its `runIds`, and its `chatTaskLinks`/`runTaskLinks`.
   - `ActivityStore.applyEvent` / `applyPeerEvent` (`packages/app/src/stores/ActivityStore.ts`) updates `this.chats` (`ActivityChat`) on `chat.upserted` and triggers completion/unread tracking (`observeChatCompletion`, `noteChatCompletion`, `clearKnownChatCompletion`).

---

### 2. Multi-User / `ActorContext` Permissions and Isolation

#### Identity Model (`apps/daemon/src/actor.ts`)
- **`LOCAL_OWNER_ACTOR`**: `{ owner: true }`, representing the local machine owner (Desktop local connection, internal daemon work, or a tunnel actor with `actor.owner === true`).
- **`memberActor(backendId, userId, visibleProjectIds)`**: `{ owner: false, backendId, userId, visibleProjectIds }`, constructed in `apps/daemon/src/backend/worker/tunnel.ts` (`actorContextOf`) from `TunnelActor` by mapping `actor.spaceIds` to linked `projectId`s in `WorkerStore`.
- **`actorKey(actor)`**: Returns `'owner'` for the machine owner, `'anonymous'` if `backendId`/`userId` is missing, or `` `${backendId}\0${userId}` `` for a backend member.
- **`actorChatOwner(actor)`**: Returns `undefined` for `owner: true` (stored as `NULL, NULL` in SQLite) or `{ backendId, userId }` for a member.

#### Read & Write Rules
- **Project access**: `canAccessProject(actor, projectId)` / `assertProjectAccess(actor, projectId)` allows all projects for `owner: true`, and only `actor.visibleProjectIds?.has(projectId)` for members.
- **Strict per-creator chat isolation**: `isOwnerVisible(owner, actor)` checks `sameChatOwner(owner, actorChatOwner(actor))`. Even when multiple users share a linked team space (`canAccessProject` is true), **chats are strictly private to their creator**:
  - Machine owner sees/modifies only `owner_backend_id IS NULL AND owner_user_id IS NULL`.
  - A backend member sees/modifies only `owner_backend_id = backendId AND owner_user_id = userId`.
  - `requireChat(store, chatId, actor)` (`apps/daemon/src/domain/chats.ts`) enforces both `canAccessProject` and `isOwnerVisible(getChatOwner(store.db, chatId), actor)`, throwing `notFound('Chat', chatId)` otherwise.
  - `listChats`, `searchChats` (`apps/daemon/src/db/chats.ts`), and `activitySnapshot` (`apps/daemon/src/domain/snapshots.ts`) all filter using `sqlChatOwnerCondition(actor, 'chats')`.
- **Command & Route Guards**:
  - `assertCommandAccess` (`apps/daemon/src/commands/index.ts`) rejects `settings.*`, `project.*`, `agent.*`, `agents.*`, `mcp.*`, `skills.*` for non-owners (`assertMachineOwner`), and validates `chatId`, `runId` (`getRunOwner`), `projectId`, `workspaceId` (`isWorkspaceVisible`), `taskId`, and `labelId`.
  - `routes.ts` enforces `OWNER_ONLY_ROUTES` for machine-level endpoints.
  - `packages/protocol/src/backendWorkspace.ts` (`classifyBackendWorkspaceRoute`, `isOwnerOnlyWorkspaceMutation`) enforces an allowlist on tunnelled requests and blocks owner-only mutations (e.g., `project.add`, `project.reorder`, `run.decide` with `allow_always`, `agent.*`/`skills.*`/`mcp.*`).
- **Event Filtering**:
  - `Store.resolveEventOwner` (`apps/daemon/src/store.ts`) marks `chat.upserted`, `chat.deleted`, `chat.pullRequests.changed`, `run.upserted`, `stream.item`, `stream.truncated`, `backend.taskUpdate`, `workflow.run.upserted`, `workflow.call.upserted`, `link.chatTask`, `link.runTask`, and run-scoped `artifact.added` as `owner_scoped = 1` with `(owner_backend_id, owner_user_id)`.
  - `Store.eventBatchAfter` filters rows by `canAccessProject(actor, row.project_id)` and `isOwnerVisible(rowOwner, actor)`, advancing `nextCursor` past hidden events so the client cursor never stalls or falls behind `floorCursor()`.
- **Existing Per-Actor State Patterns**:
  - `viewed_files` (`apps/daemon/src/db/viewed.ts`, migration v67) keys git diff viewed marks by `(project_id, folder_id, workspace_id, actor_key, scope_key, path)`.
  - `commands` (migration v66) keys command idempotency by `(actor_key, request_id)`.
  - `workspaces`, `attachments`, `annotation_draft_bindings`, `annotation_capture_pins`, and `annotation_draft_state` (migration v67) carry `(owner_backend_id, owner_user_id)`.

---

## Relevant files and modules

- **Protocol**:
  - `packages/protocol/src/domain.ts`: `Chat`, `QueuedMessage`, `QueuePause`, `ChatCompletion`.
  - `packages/protocol/src/commands.ts`: `chat.*` command schemas.
  - `packages/protocol/src/events.ts`: `ClowdyEvent`, `EventData`, `ProjectSnapshot`, `RootSnapshot`, `ActivitySnapshot`, `ActivityChat`.
  - `packages/protocol/src/backendWorkspace.ts`: `classifyBackendWorkspaceRoute`, `isOwnerOnlyWorkspaceMutation`, `BODIES`.
- **Daemon**:
  - `apps/daemon/src/actor.ts`: `ActorContext`, `ChatOwner`, `LOCAL_OWNER_ACTOR`, `memberActor`, `actorKey`, `actorChatOwner`, `isOwnerVisible`, `canAccessProject`, `sqlChatOwnerCondition`, `getChatOwner`, `getRunOwner`.
  - `apps/daemon/src/store.ts`: `Store`, `resolveEventOwner`, `eventBatchAfter`.
  - `apps/daemon/src/db/chats.ts`: `getChat`, `listChats`, `searchChats`, `upsertChat`, `setChatPlace`, `detachChat`, `setChatLastRun`, `setForkPoint`.
  - `apps/daemon/src/db/viewed.ts`: `viewed_files` per-actor persistence pattern.
  - `apps/daemon/src/db/migrations.ts`: Migrations v66–v67 adding `owner_backend_id`, `owner_user_id`, and `actor_key`.
  - `apps/daemon/src/domain/chats.ts`: `requireChat`, `saveChat`, `createChat`.
  - `apps/daemon/src/domain/snapshots.ts`: `rootSnapshot`, `activitySnapshot`, `projectSnapshot`.
  - `apps/daemon/src/commands/index.ts`: `assertCommandAccess`, `executeCommand`, `executeCommandAsync`.
  - `apps/daemon/src/commands/chat.ts`: `chatHandlers`, `chatAsyncHandlers`.
  - `apps/daemon/src/runs/queue.ts`: `ChatQueue`.
  - `apps/daemon/src/runs/completion.ts`: `ChatCompletions`.
  - `apps/daemon/src/http/routes.ts`, `apps/daemon/src/http/interactive-socket.ts`, `apps/daemon/src/http/server.ts`, `apps/daemon/src/http/sse.ts`: HTTP, WebSocket, and SSE dispatch.
  - `apps/daemon/src/backend/worker/tunnel.ts`: `actorContextOf`, `openInteractiveTunnel`.
- **Client (`packages/app`, `apps/web`)**:
  - `packages/app/src/stores/RootStore.ts`: `command`, `handleEvent`, `#handlePeerEvent`, `resolveDaemonId`.
  - `packages/app/src/stores/ProjectState.ts`: `applySnapshot`, `applyEvent`, `#apply`.
  - `packages/app/src/stores/ActivityStore.ts`: `applySnapshot`, `applyPeerSnapshot`, `applyEvent`, `applyPeerEvent`.
  - `packages/app/src/stores/UiStore.ts`: Local read state (`#seenGenerations`, `#knownGenerations`, `#seenChatCompletions`, `observeChatCompletion`, `markChatCompletionSeen`).
  - `packages/app/src/features/chats/composerDrafts.ts`: Local-only draft storage (`drafts` Map, `newChatDraftKey`, `editDraftKey`).
  - `packages/app/src/features/chats/ComposerQueue.tsx` & `packages/app/src/features/chats/commands.ts`: Queue UI & `perform`.
  - `packages/app/src/daemon/httpTransport.ts`: `HttpTransport` (`command`, `subscribe`, `#foreground`, `#background`).
  - `packages/app/src/root.ts` & `apps/web/src/WebWorkspace.tsx`: `createWebRoot` and Web workspace bootstrap.

---

## Constraints

1. **Whole-entity `chat.upserted` overwrites**: `ProjectState.#apply` replaces the full `Chat` object on `chat.upserted` (`this.chats.set(data.chat.id, data.chat)`), and `upsertChat` persists a fixed column set. Putting high-frequency or per-actor fields directly on `Chat` forces full `Chat` serialization and `ActivityStore` / `ProjectState` updates on every change.
2. **Event log (`events`) growth and pruning**: Every `Store.emit` writes a row to `events`. High-frequency updates (such as keystroke-level draft edits) emitted as `events` would bloat the log and advance `floorCursor()`, forcing unrelated clients into `410` resyncs unless debounced, coalesced, or kept out of `events`.
3. **Same-actor multi-device vs multi-actor**: A single user connecting from both Desktop and Web shares the same `actorKey(actor)` (`owner` locally, or `${backendId}\0${userId}` over the tunnel). Currently, read state (`UiStore.#seenGenerations`) and drafts (`composerDrafts.ts`) are client-local only; syncing them via daemon SQLite keyed by `actorKey` will share them across that user's Desktop and Web sessions while isolating them from teammates.
4. **Backend tunnel & `InteractiveSocket` allowlists**: Any new command or HTTP route must be added to `packages/protocol/src/commands.ts`, `INTERACTIVE_ROUTES` in `apps/daemon/src/http/interactive-socket.ts`, and `classifyBackendWorkspaceRoute` / `BODIES` in `packages/protocol/src/backendWorkspace.ts` to work in `apps/web` and across enrolled peers.
5. **Backward compatibility with older peers**: Enrolled peer daemons may run older protocol versions (as handled by `#omitTasksSupported` and `handoff` fallbacks in `HttpTransport.ts`, and `ActivitySnapshot.chatCompletions`). Clients must tolerate peers that lack new fields or reject new commands/routes.
6. **Explicit `owner_scoped` event tagging**: Any new `EventData` type in `Store.resolveEventOwner` (`apps/daemon/src/store.ts`) defaults to `scoped: false` unless explicitly handled; omitting it would leak events across actors in shared spaces.
7. **Uncreated chat drafts have no `chatId`**: `composerDrafts.ts` distinguishes existing chats (`chatId`) from pre-creation drafts (`@new-chat:<projectId>`), message-edit drafts (`edit:<chatId>:<itemId>`), and question drafts (`question:...`). Pre-creation drafts cannot be stored as columns on `chats`.

---

## Open questions

1. **Ownership & future sharing model**: Should synced read state and drafts be keyed by `(chat_id, actor_key)` (or `(project_id, key, actor_key)`) so they remain safe if chats are ever shared across team members, rather than stored as fields on `Chat`?
2. **Scope of synced drafts**: Should sync cover only existing-chat composer drafts (`chatId`), or also `@new-chat:<projectId>` drafts, attached/pending files (`composerFiles`), reply quotes (`composerQuotes`), and annotation draft bindings?
3. **Sync transport & conflict semantics for drafts**: Should drafts sync via debounced commands/HTTP `PUT` with last-write-wins (timestamp/revision) and a dedicated lightweight event (or snapshot/fetch on open) instead of `chat.upserted`?
4. **Read state semantics**: Should synced read state persist `UiStore.#seenGenerations` (last seen `completion.id` and `intermediateReply.id` per chat) on the daemon, and how should initial read state behave when opening a brand-new Web/Desktop client on an existing daemon?
5. **Older peer fallback**: When connected to an enrolled peer daemon that does not support synced read state or drafts, should the client fall back to local storage (`UiStore` / `composerDrafts`) or treat remote drafts as unsupported?

---

## Assumptions and limits

- Findings are based on static code inspection of the current `kachurun/devices` worktree (`packages/protocol`, `apps/daemon`, `packages/app`, `apps/web`); no runtime tests or live daemon/Web sessions were executed.
- The collaboration backend server code outside `apps/daemon/src/backend/worker/tunnel.ts` was not inspected; tunnelled `ActorContext` behavior is described from the daemon worker side.
