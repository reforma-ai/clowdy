# Composer Drafts: Existing-Chat & New-Chat Drafts

## Summary

Clowdy maintains two separate client-side draft systems in `packages/app/src`, both currently backed by synchronous `window.localStorage` (`saveDraftStorage`) and in-memory caches rather than synced across clients:

1. **Existing-chat drafts** (`existingChatJournal.ts` + `composerDrafts.ts`, `composerFiles.ts`, `composerQuotes.ts`, `composerAnnotations.ts`): keyed by `chatId` (or `question:<id>`), storing the ProseMirror `ComposerDoc`, uploaded `Attachment` metadata, reply quote, browser annotations mirror, staged cross-provider `sessionHandoff`, `pendingQueueEdit`, and in-flight `PendingSend` recovery state.
2. **New-chat drafts** (`NewChatDrafts.ts`, owned per project by `ProjectUi.newChatDrafts`): keyed by `projectId` in `localStorage` as an array of `NewChatDraft` records, each carrying a UUID `id`, target `daemonId`, `folderId`, `workspace` choice, `ComposerDoc`, `files`/`attachments`, `annotations`, `reply`, model/engine overrides, optional `taskId`, and in-flight `chat.create`/`chat.send` recovery state.

Attachments (`DraftFile`) are uploaded immediately to the target daemon (`AttachmentsService`) when picked; `localStorage` persists only `Attachment` metadata (`id`, `name`, `mediaType`, `size`), never raw `File` bytes or `blob:` URLs. Both `AgentList` and `ActivityStore` subscribe to draft changes to render sidebar draft rows, status dots, and space-level draft counts.

---

## How it works

### 1. Existing-chat drafts

- **Keying (`composerDrafts.ts`, `existingChatJournal.ts`)**:
  - `existingChatKey(key)` matches `key.startsWith('question:') || (!key.startsWith('@') && !key.includes(':'))`.
  - Normal chat IDs and `question:<id>` keys are persisted to `localStorage` under `clowdy:existing-composer:<key>` (with one-time read fallback from legacy `clowdy:composer-draft:<key>` and `clowdy:composer-files:<key>`).
  - Temporary `edit:<chatId>:<itemId>` keys (`editDraftKey`) stay in-memory only and are dropped when the edit session ends.
- **State shape (`State` in `existingChatJournal.ts`)**:
  - `doc: ComposerDoc` — rich document (paragraphs, code blocks, `composerMention` nodes for files/annotations/etc.).
  - `files: readonly DraftFile[]` — serialized via `serialFiles` (strips `preview` blob URL and `source: File`, keeping `key`, `name`, `mediaType`, `size`, `attachment`, `status`, `error`, `sent`).
  - `annotations?: readonly BrowserAnnotation[]`, `annotationEdit?: { id?: string; text: string }`, `annotationCaptures?: readonly string[]`.
  - `reply?: ReplyMessage` (`{ role: 'user' | 'assistant', text: string, ... }`).
  - `pending?: PendingSend` — `{ command: Send, doc, files, annotations, reply }` for durable recovery if the app reloads while `chat.send` is in flight.
  - `sessionHandoff?: { from: string; choice: ModelChoice }` — cross-provider model choice staged for the next message (`useModelChoice.ts`).
  - `pendingQueueEdit?: { command: Extract<Command, { type: 'chat.removeQueued' }>; item: QueuedMessage }`.
- **Reactivity**:
  - `composerDrafts.ts`, `composerFiles.ts`, `composerQuotes.ts`, and `composerAnnotations.ts` each maintain module-level `Map` caches and subscriber `Set`s exposed via `useSyncExternalStore` (`useDraftDoc`, `useDraftRevision`, `useDraftHasWords`, `useDraftFiles`, `useDraftFilesRevision`, `useReplyQuote`, `useAnnotations`).
  - `useDraftRevision` wraps updates in React `startTransition` so typing in one chat does not block on re-rendering the entire `AgentList`.
  - `updateExisting` updates memory immediately and best-effort persists to `localStorage`; `transitionExisting` refuses to update memory if `write()` fails (used for send/annotation/queue-edit transitions).

### 2. New-chat drafts

- **Ownership (`UiStore.ts`, `NewChatDrafts.ts`)**:
  - Each `ProjectUi` constructs `this.newChatDrafts = new NewChatDrafts(projectId, storage)` using `new-chat-drafts:<projectId>` (migrating legacy `clowdy:composer-files:@new-chat:<projectId>:<draftId>`).
  - `NewChatDrafts` registers adapters with `newChatFileStore.ts` (`registerNewChatFiles`) and `composerAnnotations.ts` (`registerNewChatAnnotations`) so `@new-chat:<projectId>:<draftId>` keys route file and annotation reads/writes into the `NewChatDraft` record.
- **State shape (`NewChatDraft` in `NewChatDrafts.ts`)**:
  - `id: string` (UUID)
  - `daemonId?: string` (target daemon in multi-machine/cloud setups; `undefined` for primary)
  - `folderId: FolderId | null`
  - `workspace: ChatWorkspaceChoice | null` (`existing` path, `main` branch, or `new` worktree)
  - `doc: ComposerDoc`
  - `createdChat?: Chat`, `firstMessage?: Omit<Extract<Command, { type: 'chat.send' }>, 'type' | 'requestId' | 'chatId'>`, `operation?: Extract<Command, { type: 'chat.create' | 'chat.send' }>`
  - `attachments?: readonly Attachment[]`, `hasFiles?: boolean`, `files?: readonly DraftFile[]`
  - `annotations?: readonly BrowserAnnotation[]`, `annotationEdit?: AnnotationEdit`, `annotationCaptures?: readonly string[]`
  - `deleting?: true` (persisted before calling `transport.deleteAnnotationDraft` so uncertain deletes can be retried)
  - `reply?: ReplyMessage`
  - `engine?: string`, `model?: string`, `effort?: string`, `fast?: boolean`
  - `taskId?: string` (links a task's Start draft via `NewChatDrafts.forTask`)
- **Transient handoff files (`UiStore.ts`)**:
  - `UiStore.pendingByDraft` (`pendingFilesFor(id)` / `takePendingFiles()`) holds in-memory `File[]` passed to `openDraft(attach, ...)` until the new-chat composer mounts and claims them. Not persisted.
- **Persistence & throttling**:
  - `NewChatDrafts.persist()` filters out empty drafts (keeping any draft with `nonempty(doc)`, `operation`, `firstMessage`, `attachments`, `files`, `annotations`, `annotationEdit`, `annotationCaptures`, `deleting`, `hasFiles`, or `reply`).
  - `updateDoc` writes the new `doc` to `localStorage` immediately, but debounces `publish()` (which clones `this.drafts` to trigger MobX observers) by `DOC_NEWS_DELAY = 400` ms unless `hasDraftWords` flips or `draft.taskId` is set.

### 3. Persistence, attachments, quotes, and annotations

- **`draftStorage.ts`**:
  - `saveDraftStorage(storage, key, value)` serializes with `JSON.stringify`, calls `storage.setItem(key, raw)`, and verifies `storage.getItem(key) === raw`. On failure (unavailable or quota exceeded), shows a one-time `toast.error` and returns `false`.
- **Attachments (`composerFiles.ts`, `useComposerFiles.ts`, `apps/daemon/src/attachments/service.ts`)**:
  - `admitFiles` enforces `@clowdy/protocol` limits: `MAX_ATTACHMENT_BYTES` (25 MiB per file), `MAX_ATTACHMENTS_PER_MESSAGE` (10 files), `MAX_ATTACHMENTS_BYTES_PER_MESSAGE` (100 MiB total).
  - `addDraftFiles` creates `DraftFile` entries (`status: 'uploading'`, `source: File`, optional `preview: URL.createObjectURL(file)` for images) and immediately calls `transport.uploadAttachment(projectId, source)`.
  - On the daemon, `AttachmentsService` writes bytes to `<dataDir>/attachments/<id>/<name>` and inserts a row in SQLite `attachments`.
  - On reload, `filesOf(key)` marks any previously `uploading` entry (no `attachment`) as `status: 'error'` (`'Upload interrupted; remove and attach the file again'`). Ready image entries without `preview` re-fetch blobs via `transport.getAttachment(projectId, file.attachment.id)` (marking 404s as missing).
  - Daemon sweep: `AttachmentsService` deletes unsent attachments (`chat_id IS NULL AND annotation_draft_id IS NULL AND task_id IS NULL`) older than `STALE_AFTER_MS` (`24 * 60 * 60 * 1000` ms = 24 hours).
- **Reply quotes (`composerQuotes.ts`)**:
  - Stored in `existingChatJournal` for existing chats; kept in an in-memory `quotes` `Map` for non-existing keys (though `NewChatDraft.reply` is persisted on `NewChatDraft` during send/handoff).
- **Browser annotations (`composerAnnotations.ts`, `annotationCapture.ts`)**:
  - Annotations already have a daemon-side collection (`getAnnotationDraftState`, `replaceAnnotationDraftState`, `acquireAnnotationCapture`, `uploadAnnotationImage`, `releaseAnnotationCapture`, `deleteAnnotationDraft`).
  - `mirrorAnnotationState` syncs daemon `AnnotationDraftState` (guarded by monotonic `revision` in `lastKnown`) into the local journal and reconciles `annotation:<id>` mention chips in `ComposerDoc`.
  - `annotationEdit` (in-progress comment text) and `annotationCaptures` (in-flight capture pin UUIDs) remain local-only.
  - `redirectAnnotations(key, chatId)` writes `clowdy:annotation-draft-redirect:<key>` to `localStorage` when a new chat is created so delayed captures still resolve to the new `chatId`.
  - Note: `TaskComposerDraft.ts` (New Task modal, separate from chat drafts) persists form fields to `clowdy:ui:<projectId>:task-draft` with `hadFiles: boolean`, keeping `File[]` in memory only.

### 4. Sidebar (`AgentList.tsx`) and `ActivityStore.ts`

- **`AgentList.tsx`**:
  - **New-chat drafts**: Iterates `ui.newChatDrafts.drafts`, rendering each as a `GridListItem` with key `@draft:<id>`:
    - In `groupedByWorktree` mode: placed inside the matching `WorktreeCard` (`draftCardKey(draft)`), synthesizing a card if `workspace.mode === 'existing'` has no card yet.
    - In `grouped` (folder) mode: placed under the matching folder group (`draftFolder(draft)`).
    - In simple mode: placed at the top of its device section (`bDrafts` before `simpleRowEntries`).
    - Drafts whose `daemonId` matches no loaded binding render as `orphanDrafts` at the top of the list.
    - `hasContent` (words, attachments, annotations/captures/deleting, `filesOf(draftKey)`, or `ui.pendingFilesFor(draft.id)`) controls the `ChatStatus` draft dot. The close (`×`) button appears only when `!hasContent` and `isUntouched(draft)` (allowing closure if `doc` still equals `taskDraftDoc(task)`).
  - **Existing-chat drafts**: On each chat row, computes `const draft = messageOf(draftOf(chat.id)) !== '' || filesOf(chat.id).length > 0;` and passes `draft` to `ChatStatus` (suppressing branch PR badges when a status dot is shown). Re-renders via `useDraftRevision()` and `useDraftFilesRevision()`.
- **`ActivityStore.ts`**:
  - Subscribes to `subscribeDrafts`, `subscribeDraftFiles`, `subscribeReplyQuotes`, and `subscribeAnnotations` to increment `this.draftRevision`, which `get spaces()` reads.
  - **Existing chats**: Marks `draft = true` when `messageOf(draftOf(chat.id)) !== '' || filesOf(chat.id).length > 0 || !!replyQuoteOf(chat.id) || comments.annotations.length > 0 || !!existingState(chat.id).pendingQueueEdit || !!comments.annotationEdit`. Adds a `draftOnly: true` `ActivityEntry` if the chat is not already listed as working/attention, and suppresses `unread` for that chat while `draft` is true.
  - **New-chat drafts**: Reads `projectUi(space.projectId).newChatDrafts.drafts`. Skips empty drafts; if `draft.createdChat` already has an entry, sets `existing.draft = true` and `existing.newDraftId = draft.id`; otherwise appends a `draftOnly: true` entry (`id: draft:<id>`, title from `createdChat?.title || messageOf(draft.doc).split('\n')[0] || New chat`).
  - `countsForSpace` and `draftTotal` count entries with `entry.draft`, while `draftOnly` entries are excluded from `working` counts.

---

## Relevant files and modules

| File | Role |
| --- | --- |
| [packages/app/src/features/chats/existingChatJournal.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/existingChatJournal.ts) | `State`, `PendingSend`, `existingState`, `updateExisting`, `transitionExisting` |
| [packages/app/src/features/chats/composerDrafts.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/composerDrafts.ts) | `draftOf`, `saveDraft`, `dropDraft`, `useDraftDoc`, `useDraftRevision`, `hasDraftWords` |
| [packages/app/src/features/chats/composerFiles.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/composerFiles.ts) | `DraftFile`, `filesOf`, `setFiles`, `admitFiles`, `useDraftFiles` |
| [packages/app/src/features/chats/useComposerFiles.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/useComposerFiles.ts) | `uploadDraftFile`, `addDraftFiles`, `useComposerFiles` (preview fetch & send validation) |
| [packages/app/src/features/chats/composerQuotes.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/composerQuotes.ts) | `replyQuoteOf`, `setReplyQuote`, `dropReplyQuote`, `useReplyQuote` |
| [packages/app/src/features/chats/composerAnnotations.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/composerAnnotations.ts) | `annotationDraftOf`, `mirrorAnnotationState`, `redirectAnnotations`, `registerNewChatAnnotations` |
| [packages/app/src/features/chats/annotationCapture.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/annotationCapture.ts) | `acquireDraftCapture`, `uploadDraftCapture`, `associateDraftCapture`, `abandonDraftCapture` |
| [packages/app/src/features/chats/newChatFileStore.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/newChatFileStore.ts) | Registry routing `@new-chat:<projectId>:<draftId>` file operations to `NewChatDrafts` |
| [packages/app/src/features/chats/draftStorage.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/draftStorage.ts) | `saveDraftStorage` with read-back verification and error toast |
| [packages/app/src/features/chats/Composer.tsx](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/chats/Composer.tsx) | Orchestrates sending, recovery (`giveBack`), `pendingQueueEdit`, and `annotationDraft` binding |
| [packages/app/src/stores/NewChatDrafts.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/stores/NewChatDrafts.ts) | `NewChatDraft` model, `NewChatDrafts` MobX store, `DOC_NEWS_DELAY` throttling |
| [packages/app/src/stores/UiStore.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/stores/UiStore.ts) | Instantiates `NewChatDrafts` per project, manages `draftId`/`draftFolderId`/`draftWorkspace`/`pendingByDraft` |
| [packages/app/src/stores/ActivityStore.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/stores/ActivityStore.ts) | Computes `draft` / `draftOnly` entries and `draftTotal` across spaces |
| [packages/app/src/features/agents/AgentList.tsx](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/agents/AgentList.tsx) | Renders `@draft:<id>` rows, existing-chat draft dots, and untouched draft close actions |
| [packages/app/src/features/agents/worktreeCards.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/packages/app/src/features/agents/worktreeCards.ts) | `worktreeKey`, `worktreeCards` used to group new-chat drafts by worktree |
| [apps/daemon/src/attachments/service.ts](file:///Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy/apps/daemon/src/attachments/service.ts) | `AttachmentsService`, `STALE_AFTER_MS` (24h sweep), disk storage under `<dataDir>/attachments` |

---

## Constraints

1. **Attachments are daemon-resident, not inline in `localStorage`**: `DraftFile.source` (`File`) and `preview` (`blob:` URL) are non-serializable. Only `Attachment` metadata (`id`, `name`, `mediaType`, `size`) is persisted, and bytes live on the target daemon (`<dataDir>/attachments/<id>/<name>`). Unsent attachments are swept after `STALE_AFTER_MS` (24 hours).
2. **Machine-local fields on `NewChatDraft`**: `NewChatDraft` includes `daemonId`, `folderId`, and `workspace` (`existing.path` is a machine-local filesystem path). A `NewChatDraft` bound to a local worktree path or offline daemon cannot be resolved on another client unless that daemon is reachable or the workspace reference is portable.
3. **Recovery vs. user-authored state**: `PendingSend`, `operation`, `firstMessage`, `createdChat`, `deleting`, `pendingQueueEdit`, `annotationCaptures`, and `clowdy:annotation-draft-redirect:` are client-side idempotency/crash-recovery records tied to specific in-flight `requestId`s or capture UUIDs. Syncing them naively across devices could trigger duplicate `chat.create`/`chat.send` retries or clobber local recovery.
4. **Separate annotation sync protocol**: `composerAnnotations` already syncs `annotations` with the daemon using revisioned `AnnotationDraftState` (`mirrorAnnotationState`), while `annotationEdit` and `annotationCaptures` are local. Any broader draft sync must not overwrite daemon-authoritative annotation revisions.
5. **External-store + `localStorage` coupling**: Existing-chat draft modules use module-level `Map`s, `useSyncExternalStore`, and synchronous read-back verification (`saveDraftStorage`). `NewChatDrafts` uses MobX with a 400 ms `DOC_NEWS_DELAY` debounce. Remote updates must update both caches and notify subscribers without disrupting active editor focus/selection.
6. **Indicator discrepancy**: `AgentList` checks only `messageOf(draftOf(chat.id))` and `filesOf(chat.id)` for existing-chat draft dots, whereas `ActivityStore` also treats `replyQuoteOf`, `annotations`, `annotationEdit`, and `pendingQueueEdit` as active drafts.

---

## Open questions

1. **Sync scope (per-actor vs. per-chat, and which draft types)**:
   - Should synced drafts be **per-actor** (private to one user across their Desktop and Web sessions) or **per-chat** (visible to collaborators in a shared Space)?
   - Should **new-chat drafts** (`NewChatDrafts`) sync across Desktop and Web, or only **existing-chat drafts** (given `NewChatDraft`'s machine-specific `daemonId`/`folderId`/`workspace.path` and `taskId` coupling)?
2. **Which fields sync vs. stay local**:
   - Which fields should sync (`doc`, uploaded `Attachment` refs, `reply`, `engine`/`model`/`effort`/`fast`) versus remain device-local (`PendingSend`/`operation` recovery, `pendingQueueEdit`, `sessionHandoff`, `annotationEdit`, `annotationCaptures`, failed/uploading `DraftFile`s with local `File` handles, `TaskComposerDraft`)?
3. **Conflict resolution & live editing**:
   - When Desktop and Web edit the same draft (or one sends/clears while the other is offline), what is the resolution rule (e.g., Last-Write-Wins per field vs. whole-draft with server/logical timestamps)?
   - How should incoming remote draft updates behave if the local composer is currently focused or has unsaved keystrokes?
4. **Attachment lifetime & cross-client availability**:
   - Should `STALE_AFTER_MS` (24 hours) be extended or exempted for attachments referenced by a synced draft?
   - How should a client render/handle synced `DraftFile`s if the owning daemon is temporarily offline (e.g., Web viewing a draft whose attachments live on a sleeping Desktop daemon)?
5. **Storage & `ActivityStore` hydration**:
   - Where does the authoritative synced draft state live (daemon SQLite vs. collaboration backend vs. both), and should `ActivityStore` receive lightweight draft-presence metadata in snapshots/events rather than requiring full `ComposerDoc` payloads for unopened spaces?

---

## Assumptions and limits

- Findings are based on static inspection of `packages/app/src` and `apps/daemon/src/attachments/service.ts`; no tests or runtime checks were run.
- `apps/web`-specific bootstrap/storage wiring outside `packages/app/src` was not inspected; `packages/app/src/stores/storage.ts` shows `browserStorage()` reads `window.localStorage` directly.
