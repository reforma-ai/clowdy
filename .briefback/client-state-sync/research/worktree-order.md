# Sidebar Worktree and Chat Ordering

## Summary

Sidebar ordering and fold state (`chatOrder`, `worktreeOrder`, `worktreeCreations`, `worktreeMoves`, `collapsedWorktrees`, `collapsedFolders`, `expandedChats`, `groupByFolder`, `groupByWorktree`) are stored client-side in `ProjectUi` (`packages/app/src/stores/UiStore.ts`) and persisted to `KeyValueStorage` (`window.localStorage` by default) under `clowdy:ui:${uiProjectId}`. Worktree cards are keyed by `@worktree:<encodedFolderId>:<encodedNormalizedPath>` (`worktreeKey` in `packages/app/src/features/agents/worktreeCards.ts`), without a daemon ID in the persisted key. For the **same** machine daemon, `folderId`, `folder.path`, and `chatId` match between Desktop and Web, **but** `uiProjectId` differs: Desktop uses the local daemon's `project.id` (`prj_...`), whereas Web (`cloudOnly: true`) uses `keyOf(choice)` (`JSON.stringify([connectionId, backendId, userId, spaceId])`).

---

## How it works

### Storage and persistence (`UiStore.ts`)

`ProjectUi` (`packages/app/src/stores/UiStore.ts`) maintains the sidebar layout and ordering fields per project:

- `chatOrder: readonly ChatId[]` — manual order of root chats; chats absent from this array sort above it, newest first.
- `worktreeOrder: readonly string[]` — ordered list of `@worktree:<folderId>:<path>` keys.
- `worktreeCreations: Readonly<Record<string, { time: number; chatId: ChatId }>>` — creation timestamps and originating `chatId` for newly created worktrees, used to insert new worktrees newest-first within their folder.
- `worktreeMoves: readonly string[]` — worktree keys that have been manually reordered via drag-and-drop, so subsequent `placeNewWorktree` calls preserve their manual position.
- `collapsedWorktrees: readonly string[]` — collapsed worktree card keys.
- `collapsedFolders: readonly FolderId[]` — collapsed folder group IDs (when `groupByFolder` is enabled and `groupByWorktree` is disabled).
- `expandedChats: readonly ChatId[]` — root chats whose thread/sub-agent rows are expanded.
- `groupByFolder: boolean` and `groupByWorktree: boolean` — layout mode (`simple`, `folder`, or `worktree`).

A MobX `reaction` in `ProjectUi`'s constructor serializes these fields into `StoredProjectUi` and writes them via `writeStored(storage, key, value)` where `key = clowdy:ui:${projectId}`. By default in `RootStore` (`packages/app/src/stores/RootStore.ts`), `storage` is `browserStorage()` (`window.localStorage` in `packages/app/src/stores/storage.ts`).

### Chat ordering (`visibleChats` and `useChatListOrder`)

1. `visibleChats(chatList, ui.chatOrder)` (`packages/app/src/features/agents/agentTree.ts`) filters out archived chats, side chats (`isSideChat`), and threads whose parent is active, then sorts by:
   `(rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1) || b.createdAt - a.createdAt`.
   Unlisted chats get rank `-1`, placing new chats at the top, newest first.
2. Manual reordering in `useChatListOrder` (`packages/app/src/features/agents/useChatListOrder.ts`) calls `move(id, targetId, position)`. It reorders within `siblingsOf(id)` (scoped to the same worktree when `groupByWorktree` is on, or the same folder when `groupByFolder` is on), preserves archived chat slots from `ui.chatOrder` so restoring an archived chat recovers its position, and calls `ui.setChatOrder(order, visibleChatId)`.

### Worktree keys and ordering (`worktreeCards.ts`, `AgentList.tsx`, `DraftChat.tsx`)

1. **Key format**: `worktreeKey(folderId, path)` (`packages/app/src/features/agents/worktreeCards.ts`) strips trailing slashes (`/[\\/]+$/`), normalizes Windows drive paths (`/^[a-z]:[\\/]/i`) to forward slashes + lowercase, and returns:
   `@worktree:${encodeURIComponent(folderId)}:${encodeURIComponent(normalized)}`.
   `chatWorktreeKey(chat, cards)` prefers an existing card matching `workspace.id` (to handle Git canonicalization such as `/private/var` on macOS) and falls back to `worktreeKey(workspace.folderId, workspace.path)`.
2. **Card assembly and sorting**:
   - `worktreeCards(...)` builds `bAdditional` cards from actual Git worktrees (`FolderWorktrees[]`) and active chat `workspace` records, recording `orderAliases` when a chat's workspace path differs from Git's canonical path. It sorts additional cards by `worktreeRank(a, rank) - worktreeRank(b, rank)` (`Math.min` across `card.key` and `card.orderAliases`).
   - `AgentList.tsx` also builds `bMain` cards for each folder's main checkout (`worktreeKey(group.folder.id, group.folder.path)`) and sorts `bCards = [...bMain, ...bAdditional]` by `folder` index, then `main` first, then `worktreeRank`.
   - A `useEffect` in `AgentList.tsx` normalizes `ui.worktreeOrder` to include Git's canonical key alongside any alias via `ui.setWorktreeOrder(next)`.
   - `cardDomKey(card)` in `AgentList.tsx` appends `@${encodeURIComponent(card.daemonId)}` only for React DOM keys when multiple bindings share the same `card.key`; `ui.worktreeOrder` and `ui.collapsedWorktrees` themselves do **not** include `daemonId`.
3. **New worktree placement**: When `DraftChat.tsx` submits a `chat.create` command with `workspace.mode === 'new'`, it calls `ui.placeNewWorktree(chat.workspace.folderId, [canonical, key], chat.createdAt, chat.id)`. `placeNewWorktree` inserts the new worktree at the top of that folder's worktrees (ordered newest-first by `worktreeCreations`), unless `worktreeMoves` or `worktreeCreations` already marks it to preserve its slot, updates `worktreeCreations`, removes the key from `worktreeMoves`, and writes `worktreeOrder`.
4. **Manual worktree reordering & folding**: `useChatListOrder.ts` (`moveCard`) reorders non-main `cardSiblings` (same `folder.id` and `daemonId`), calls `ui.markWorktreesMoved(...)` for the moved card and target (plus `orderAliases`), and calls `ui.setWorktreeOrder(...)`. Folding calls `ui.toggleWorktreeCollapsed(card.key)` / `ui.expandWorktree(key)`.

### Desktop vs Web key compatibility

- **Same machine daemon (`folderId`, `path`, `chatId`)**: When Desktop views its local daemon (or an enrolled daemon) and Web (`cloudOnly: true`) views that **same** enrolled daemon via `BackendDaemonTunnel`, both read `Project`, `ProjectFolder` (`id`, `path`), `Chat`, and `FolderWorktrees` from the same daemon SQLite DB and filesystem. Thus `folderId`, `folder.path`, `chatId`, and `@worktree:<folderId>:<path>` match identically.
- **`uiProjectId` mismatch**: `RootStore.projectUi(projectId)` calls `this.ui.forProject(this.uiProjectIdFor(projectId))`. On Desktop for a local project, `uiProjectIdFor` returns the daemon's `project.id` (`prj_...`). On Web (`cloudOnly: true`), `RootStore.projects` is `[]` and Spaces live in `allSharedSpaces`, so `uiProjectIdFor` maps the enrolled daemon's `project.id` (via `peer.spaceLinks`) to `keyOf(choice)` (`JSON.stringify([connection.id, connection.backendId, connection.user?.id, space.id])`).
- **Different machines in the same Space**: Each machine daemon has its own `project.id`, `folder.id`, OS `folder.path`, and `chat.id`s. Keys from Machine A do not match Machine B.

---

## Relevant files and modules

- `packages/app/src/stores/UiStore.ts` — `ProjectUi`, `StoredProjectUi`, `uiKey`, `placeNewWorktree`, `markWorktreesMoved`, `setWorktreeOrder`, `toggleWorktreeCollapsed`, `setChatOrder`.
- `packages/app/src/stores/storage.ts` — `KeyValueStorage`, `browserStorage`, `readStored`, `writeStored`.
- `packages/app/src/stores/RootStore.ts` — `uiProjectIdFor`, `projectUi`, `projectBindings`.
- `packages/app/src/features/backends/sharedSpaceDirectory.ts` — `keyOf(SharedSpace)`.
- `packages/app/src/features/agents/worktreeCards.ts` — `worktreeKey`, `chatWorktreeKey`, `worktreeRank`, `worktreeCards`.
- `packages/app/src/features/agents/agentTree.ts` — `visibleChats`.
- `packages/app/src/features/agents/AgentList.tsx` — `bMain`/`bAdditional` card assembly, `cardDomKey`, alias normalization effect, `collapsedWorktrees` usage.
- `packages/app/src/features/agents/useChatListOrder.ts` — `useChatListOrder`, `move` (chats), `moveCard` (worktrees).
- `packages/app/src/features/agents/DraftChat.tsx` — `placeNewWorktree` call on `chat.create` with `workspace.mode === 'new'`.
- `packages/app/src/features/agents/Screen.tsx` — passes `ui.chatOrder` and `bindings` into `AgentList`.

---

## Constraints

- **Machine-scoped identifiers**: `chatOrder` (`ChatId[]`) and `worktreeOrder` (`@worktree:<folderId>:<path>`) are tied to a specific machine daemon's IDs and filesystem paths. They cannot be applied across different machines, even within the same Space.
- **No `daemonId` in `ProjectUi` keys**: `ProjectUi` stores a single `chatOrder`, `worktreeOrder`, and `collapsedWorktrees` per `uiProjectId`, even when a Space has multiple enrolled machine bindings rendered in `AgentList.tsx`.
- **Whole-array replacement**: `setWorktreeOrder` and `setChatOrder` replace the entire array on each move or creation. Naive last-write-wins sync of the whole array would drop concurrent reorders or new worktrees/chats from another client.
- **`uiProjectId` divergence**: Syncing by `clowdy:ui:${uiProjectId}` directly will not match between Desktop (local `prj_...`) and Web (`keyOf(choice)`).

---

## Open questions

1. **Sync scope**: Should `worktreeOrder` and `chatOrder` be synced per `(userId, machineId, spaceId/projectId)` (e.g., stored on the machine daemon or keyed by `machineId` on the backend), and should `collapsedWorktrees`, `collapsedFolders`, `expandedChats`, `groupByFolder`, and `groupByWorktree` sync as well or remain per-browser/per-device?
2. **Conflict resolution for ordered lists**: How should concurrent reorders or `placeNewWorktree` / new `chatId` insertions from Desktop and Web be merged (e.g., using `worktreeCreations` + `worktreeMoves`, fractional/CRDT ordering, or server-side merge)?
3. **Multi-user on shared machines**: On a machine with `workspace.access === 'granted'` for another user, should `worktreeOrder` and `chatOrder` be per-user (requiring `userId` scoping) or shared?

---

## Assumptions and limits

- Findings are based on static code inspection of `UiStore.ts`, `RootStore.ts`, `worktreeCards.ts`, `agentTree.ts`, `AgentList.tsx`, `useChatListOrder.ts`, `DraftChat.tsx`, `Screen.tsx`, and `sharedSpaceDirectory.ts`. No runtime tests or edits were executed.
