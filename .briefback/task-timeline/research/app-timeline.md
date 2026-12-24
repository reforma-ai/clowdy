# Task timeline: research on the app side

Scope: the task detail panel (`DetailPanel`), the comments, the Activity section, the Chats sections, the composer, the author and chat resolution, and the message styling to reuse. No code was changed.

The working tree has uncommitted edits from before this research, in `packages/app/src/features/tasks/MarkdownPlate.tsx`, `MarkdownPlate.module.css`, `DescriptionField.tsx` and `DescriptionField.test.tsx`, and in `packages/components/src/MarkdownEditor/FloatingToolbar.tsx` and `MarkdownEditor.tsx`. `MarkdownPlate` is the composer's editor, so the line numbers for it are as of this tree. Re-check them after those edits land.

## Summary

- The panel's order today is: Description, Subtasks, Shared chats or Chats, Results, Locations (local Spaces only), **Activity** (`LatestActivity`), **Comments** (`CommentsSection`). Comments sit at the end under the composer.
- **Activity** is computed in memory from the task and its runs (`taskActivity` in `taskView.ts:323`). It has no fetch, and it is capped at 5 entries (`limit = 5`, `taskView.ts:328`), newest first.
- **Comments** come from `useTaskComments`. For a local project it calls `transport.getTaskComments` with pages. For a backend Space it calls `project.source.comments()`, which reads the whole task detail once.
- The composer grows on focus because of a `:focus-within` rule that sets `min-height: 6rem` on the editor's root element. The Markdown editor then grows again with the text, up to a 16rem cap. The details are in section 1.
- Author and chat resolution differs between a local project and a backend Space. A backend agent comment loses its `chatId` and `runId` in `mapActor`, so a link to the agent's chat cannot be built from comment data today. The details are in section 3.
- For styling, the parts to reuse are `AgentAvatar` (squircle head), `UserBubble`'s `.bubble` (squircle speech card, with one square corner), and `AgentMark` (provider icon). None of them is used by `Comment` as a provider icon yet.

## 1. Why `Write a comment` grows on focus

Files: `packages/app/src/features/tasks/CommentEditor.module.css`, `CommentEditor.tsx`, `MarkdownPlate.module.css`, `MarkdownPlate.tsx`.

- `CommentEditor.module.css:7-9`: `.editor:focus-within` sets `--clowdy-markdown-page-padding: var(--spacing-lg)`. The page padding is larger on focus.
- `CommentEditor.module.css:11-14`: `.editor:focus-within > * { min-height: 6rem; }`. The direct child of `.editor` is the `MarkdownPlate` root (`.plate`), since `CommentEditor` renders `<div ref={frame} className={styles.editor}>` around `<MarkdownPlate>` (`CommentEditor.tsx:98-100`). So on focus the whole plate, footer included, is at least 6rem tall. The comment is written in that minimum, and the footer (Send) moves with it.
- `MarkdownPlate.tsx:21-28` renders `.plate` (`data-variant`, `data-bounded`), then `MarkdownEditor` with `toolbar="compact" {...props} className={cn(styles.editor, className)}`, then `.footer`. Because `...props` comes after `toolbar="compact"`, `CommentEditor`'s `toolbar="floating"` overrides it, so the composer gets the floating toolbar. `isBounded` is consumed by `MarkdownPlate` and sets `data-bounded`.
- `MarkdownPlate.module.css:30-35`: `.editor` sets `--clowdy-markdown-height: auto`, so the height follows the text.
- `MarkdownPlate.module.css:45-47`: `.plate[data-bounded] .editor { max-height: 16rem; }`. This is the only cap. It is a maximum, not a fixed height, so the composer starts small on a fresh open and grows with the text, and it jumps to 6rem on focus.
- `MarkdownPlate.module.css:14-16`: `.plate:focus-within { border-color: var(--color-primary); }`. This one is fine and is about the border only.

So the 6rem jump comes from `CommentEditor.module.css:11-14`. Removing that block, or replacing it with a fixed height on the editor body (not on the plate), fixes the growth. A fixed composer height also needs `isBounded` to use a height rather than `max-height`. Note that `MarkdownEditor` also has its own `min-height` rules (`MarkdownEditor.module.css:53`, `calc(var(--spacing-30) + ...)`) that a fixed height would need to respect. Open question: which height the design asks for, and whether the editor's own minimum is enough.

## 2. Panel sections, Activity, Comments, Chats

Files: `DetailPanel.tsx`, `DetailSections.tsx`, `CommentsSection.tsx`, `Comment.tsx`, `SharedTaskChats.tsx`, `taskView.ts`, `taskChats.ts`, `taskChatActivity.ts`.

Render order in `DetailPanel.tsx` (JSX, from the lines given):
- `:243` `DescriptionField`
- `:246` `SubtasksSection`
- `:259` `SharedTaskChats` (backend Spaces, with `localChatOf`, `remoteChatOf`, `onOpenLocal`, `onOpenRemote`)
- `:352` `TaskChats` (local chats, `onOpen` calls `openChat`)
- `:360` `Results`
- `:370` `isReadOnly` passed to the rest
- `:377` `LocationsSection` (local Spaces only)
- `:379` `LatestActivity activity={taskActivity(task, taskRuns, project.runs, labelOf)}`
- `:381` `CommentsSection taskId onOpenRun={openRun} onOpenTask={id => nav.openTask(id)}`

Components:
- `DetailSections.tsx:29` `Section` is the shared header (title, count badge, aside). Every section uses it. `None` (`:43`) and `InlineRetry` (`:50`) are the empty and failure lines.
- `DetailSections.tsx:65` `TaskChats` draws local chats: a `GridList` of `GridListItem`, with `ChatIcon` (`showStatus={false}`) as the icon and a `RunStatusPill` or a "created" chip as the end affix. Its indent comes from `depth`.
- `DetailSections.tsx:185` `LatestActivity` draws the Activity list. Each entry has an `AgentAvatar` for a run (`event.run.role`) or a `Box` icon otherwise, the text, and a relative time from `formatAgo` with a 30s `useNow` clock (`:172`). It draws no provider icon and no link.
- `SharedTaskChats.tsx:18` is a `observer` component. It polls `source.taskChats(taskId)` every `POLL_INTERVAL_MS` (`:58`). Its rows come from `taskChatActivityRows`. The icon is `AgentMark engine={row.engine}`, which is the provider icon. `onAction` opens the chat only when the row is openable (`:93-99`), using `onOpenRemote` for a remote row and `onOpenLocal` for a local one.
- `CommentsSection.tsx:35` renders the Section with the comment count, the list of `Comment` rows, and the composer at the end. `isReadOnly` disables the composer and the Edit and Delete actions. It keeps a draft per task in `ProjectUi.commentDraft` (`UiStore.ts:1867`, `setCommentDraft:1875`).
- `Comment.tsx:33` renders one comment: an `AgentAvatar` head (`:50`), then the author (`:51`), the time (`:52-58`), and `edited` when `editedAt` is set. The body is Markdown, with `padding-inline-start: calc(var(--spacing-28) + var(--spacing-md))` (`Comment.module.css:41-42`), so it sits under the name, clear of the avatar. The avatar role is `executor` for a user's comment and `orchestrator` for anything else (`Comment.tsx:50`). So an agent's comment shows the Layers mark, not the provider icon.

Activity and Comments are two separate lists with two sort orders. Activity is newest first and capped at 5. Comments are oldest first and unlimited, and have no time rule of their own.

## 3. Author and chat resolution

### Local project (no `project.source`)

`CommentsSection.tsx:69-87` (`authorOf`):
- `author.kind === 'user'` → "You" (`m.desktop_conversation_you()`).
- `author.kind === 'provider'` → the raw `author.provider` string (`:75`). No provider icon, no link, and no `providerName` mapping (`taskView.ts:270-274` has one, and it is not used here).
- `author.kind === 'run'` → `run ? <button className={styles.agent} onClick={() => onOpenRun(run.id)}>{labelOf(run)}</button> : 'Agent'`. The button opens the run in Agents through `openRun` (`DetailPanel.tsx:132`, which calls `openRunInAgents` from `archiveChat.ts:157`). It is not a chat link.
- When the run has been deleted, the author is plain text, `Agent`.

Chat icons on local lists: `TaskChats` uses `ChatIcon`, which resolves the provider with `startedChatProvider(chat, run)` and draws `AgentMark` (`ChatIcon.tsx:17-41`, `AgentMark.tsx:6-10`). So the provider mark exists for chats, but not for comments.

Click-to-open chat: `TaskChats` calls `openChat(root, project, ui, chatId)` (`DetailPanel.tsx:354`). `openChat` is `archiveChat.ts:110`, and it ends in `UiStore.openChat` (`UiStore.ts:1160`). For a comment, the path is `openRun` (Agents), not the chat.

### Backend Space (`project.source` set)

- `taskSource.ts:718` `authorLabel(commentId)` returns a string only. It returns `'Member'` when the author is unknown (`:721`), `'You'` for the connection's own member (`:729`), the member's name from `assignees` (`:731`), and for an agent `m.desktop_connections_agent_on_v0({ v0: machineName })` or `'Agent'` (`:723-727`). The result is a string, so it is never a link.
- `taskSource.ts:196` `commentAuthors` is an observable map from comment id to `BackendActor`. It is filled in `comments()` (`taskSource.ts:669`), so `authorLabel` is only right after the comments have been read.
- `taskMapping.ts:35-37` `mapActor` turns a `BackendActor` into a plain `Actor`. An agent becomes `{ kind: 'provider', provider: 'agent' }`. **The `chatId` and `runId` of the agent are dropped here.** `packages/protocol/src/backend.ts:358-360` declares them as optional on the agent variant (`chatId?: string; runId?: string`). So the data for a chat link exists in the backend's response and is lost in the mapping. The comment therefore cannot link to the agent's chat.
- `taskSource.ts:761` `memberName(userId)` is the name used by the chat rows (`SharedTaskChats` → `taskChatActivityRows`).

### Shared chats (`SharedTaskChats`)

- `taskChatActivity.ts:84-110` `taskChatActivityRows` decides each row. A readable row (`item.readable`) is the member's own chat or a chat of this Space. A row with `item.localChat` is a chat on some machine: `localChatOf(machineId, localChatId)` is used first (`:98`), and when that does not resolve, `remoteChatOf` (`:101`). A row that cannot be resolved shows "Chat unavailable" (`:93`).
- `localChatResolver` (`taskChatActivity.ts:38-47`) allows a local chat only when `machineId` is this computer's machine on the backend. That is the correct boundary, and it means a comment's agent on another machine can only open through `remoteChatOf`.
- `DetailPanel.tsx:262` supplies `localChatOf` through `localChatResolver`. `DetailPanel.tsx:267` supplies `remoteChatOf`. `DetailPanel.tsx:290-293` is `onOpenLocal` → `openChat`. `DetailPanel.tsx:295-336` is `onOpenRemote`, which finds or enrolls the remote Space and then opens the chat (`ensureEnrolledSpace`, `RootStore.ts:3586`).

### Gaps in resolution

1. Comments never link to chats. Local agent comments open the run in Agents, not the chat. A timeline with a clickable provider icon needs the run's orchestrator chat: `taskChats.ts` already has `chatOfRun(all, run)` for this. Then the link can use `openChat`, with `openRun` as the fallback.
2. Backend agent comments lose their `chatId` and `runId` in `mapActor` (`taskMapping.ts:35-37`). They need to keep them, as an `Actor` variant or as extra fields, before a chat link can exist.
3. A provider author (`kind === 'provider'`) is shown as its raw string. There is no provider icon and no `providerName` mapping.
4. `authorLabel` can only say "Member" or "Agent on <machine>", so a backend comment's author cannot carry an icon or a link without changing its return type.
5. A deleted run gives plain "Agent" text. A timeline item for it should say so and carry no link.

## 4. How task detail, comments and events are fetched and refreshed

### Local project

`useTaskComments.ts:64-130`:
- It reads with `readComments` (`:36`) through `transport.getTaskComments(taskId, { limit: COMMENTS_PAGE_SIZE, cursor })` (`:78-83`), walking pages up to `MAX_COMMENTS`.
- The transport is `useOptionalPlaceTransport({ projectId }) ?? root.transport` (`:67`).
- A change is seen through `project.commentsRevision(taskId)` (`:68`, `ProjectState.ts:804-806`). That number is bumped by `applyEvent` on `task.comment.upserted`, `task.comment.deleted` and `task.deleted` (`ProjectState.ts:321`, `:340`, `:343`).
- The first read waits `FETCH_DELAY_MS`, and a later read waits `REFRESH_DELAY_MS` after the last change, so a burst is one read (`:76-107`).
- The old comments stay on screen until the new ones arrive, and a failed refresh keeps them with `refreshError` (`:97-102`).

`useTaskArtifacts.ts:23-55`:
- It calls `transport.getTaskDetail(taskId)` (`:35`) and refreshes on `project.artifactsRevision` (`:27`), which counts `artifact.added`. `FETCH_DELAY_MS` is 120 ms (`:17`).
- `getTaskDetail` (`transport.ts:598`, `fixtureTransport.ts:2484`, `httpTransport.ts:1342`) returns `task`, `attachments`, `chatIds`, `runIds` and `artifacts`. It does **not** return comments. A timeline that wants comments and artifacts together must either read both or add comments to `TaskDetail`.

Activity is not fetched at all. It is derived from `project.runs` and the task, on each render (`DetailPanel.tsx:379`).

### Backend Space

- `taskSource.ts:598` `watch()` follows the board revision while the window is visible. It polls every `POLL_INTERVAL_MS` (`taskSource.ts:42`, 3000 ms) through `#schedule` (`:629`) and `#onVisibility` (`:620`). **This is polling, not an SSE stream.** I did not find an `EventSource` in `taskSource.ts`. The `text/event-stream` handling in `httpTransport.ts` is the local daemon's event feed.
- `taskSource.ts:378` `refresh()` re-reads the board. `:652` `task(idOrKey)` reads one task. `:665` `comments(taskId)` reads the whole task detail (`GET /tasks/:id`) and fills `commentAuthors`.
- `useTaskComments` for a backend Space calls `project.source.comments(taskId)` (`useTaskComments.ts:80-82`), so every refresh re-reads the whole task.
- `SharedTaskChats` polls `source.taskChats` every 3 s while the panel is open (`SharedTaskChats.tsx:58`).
- Open question: I did not verify that a comment-only write bumps the board revision that `watch()` follows. If it does not, a comment from another member appears only after a board refresh. I also did not find where a backend Space's comment changes reach `commentsRevision`.

### Transport hooks

- `packages/app/src/daemon/transport.ts:598`: `getTaskDetail`, and `:599-601` `getTaskDetailByKey` (404 for a key that is not in the project).
- `packages/app/src/daemon/fixtureTransport.ts:2484` `getTaskDetail` seeds two demo attachments on the first open of the first task, and returns clones. `:2525` `getTaskComments`.
- `packages/app/src/daemon/httpTransport.ts:1342` `getTaskDetail`, `:1346` `getTaskDetailByKey`.

## 5. Styling to reuse

Tokens and patterns found in the code (names as they appear):

- **Squircle radius and corner**, the house pattern: `border-radius: calc(var(--radius-lg) * var(--squircle-radius-factor)); corner-shape: superellipse(var(--squircle-value));` (`AgentAvatar.module.css:8-9`, `MarkdownPlate.module.css:9-10`). `packages/components/AGENTS.md` requires this form.
- **Speech bubble**: `UserBubble.module.css:38-53` `.bubble`. It uses `--radius-xl`, `--color-chat-message` and `--color-chat-message-content`, with `border-bottom-right-radius: 0` on the person's side. The mirror for a left-aligned card is `border-bottom-left-radius: 0`. It also has `max-width: 90%`, `padding: var(--spacing-md)`, `overflow-wrap: anywhere`, and `align-items: flex-start`. Recommend extracting it (for example as a shared class or a `Bubble` in `packages/components`) rather than copying it into a comment file, since `packages/components/AGENTS.md` says to extend the shared piece instead of building a parallel one.
- **Author head**: `AgentAvatar` (`stream/AgentAvatar.tsx:15-21`, `.avatar` 28px, or `md` 36px, `--color-primary-muted-light` background, `--color-primary-text` icon). `Comment.module.css:10-16` is the head row (`gap: var(--spacing-md)`, `min-height: var(--spacing-20)`). `Comment.module.css:18-24` is the author, with `font-weight: 400`.
- **Time**: `Comment.module.css:26-31` `.time` uses `@ruleset typography-text-xs` and `--color-secondary-muted-text`.
- **Provider mark**: `AgentMark` (`features/agents/AgentMark.tsx:6-10`) draws `ProviderIcon agentId={engine}`, or a `Message` icon when the engine is unknown. `ChatIcon` (`features/agents/ChatIcon.tsx:17`) uses it with the status dot. `ThreadCards.tsx:284` uses `AgentMark size={12}` in the thread message's head.
- **Clickable name**: `ThreadCards.tsx:54-73` `ChatName` uses `Button variant="inline" size="unset" truncate`, and it falls back to plain text when there is no `onOpen`. `ThreadCards.tsx:27` `useOpenChat` returns `undefined` when the project does not have the chat. This is the pattern to copy for a provider-icon link: it degrades to text instead of breaking.
- **Agent name button**: `CommentsSection.module.css:7-27` `.agent` is a bare `<button>` with the author line's weight, underline on hover, and a focus ring. A link built on `Button variant="inline"` (as in `ThreadCards`) is more consistent.
- **Message from another chat**: `ThreadCards.tsx:270-293` `ThreadMessageCard` puts a `Clamp` bubble over a head with a 12px provider mark and a clickable chat name. Its layout is the closest existing pattern to the timeline card.
- **Composer**: `MarkdownPlate.module.css` `.plate` (`:1-12`) has a subtle fill (`--color-secondary-muted-light`), a border (`--color-secondary-muted-border`), and a squircle radius. The `.footer` (`:49-55`) puts buttons at the end.

Consistency rules from `packages/components/AGENTS.md`:
- Tokens only, no raw colours, durations, z-index or shadows.
- CSS modules wrap their rules in `@layer components`.
- Typography through `@ruleset typography-*`, the focus ring through `@ruleset focus-ring`.
- A list of interactive rows must use `@clowdy/components/List` (`Menu`, `ListBox` or `GridList`). A timeline that is a plain stack of cards is not a list of rows, but any clickable row in it should use the shared list components.
- UI copy of one sentence or phrase has no final period (root `AGENTS.md`).

I did not read `DESIGN.md` or `packages/styles/AGENTS.md`, so the choice of card background (chat-message tokens or the muted fill) is not settled here.

## 6. Gaps and recommendations

1. **Composer height**: remove `CommentEditor.module.css:11-14` (the `min-height: 6rem` on focus). For a fixed composer, set a height on the editor body inside `MarkdownPlate` (for example `isBounded` → a fixed height with an inner scroll), not on the plate. Keep the focus border (`MarkdownPlate.module.css:14-16`).
2. **Timeline data**: merge `taskActivity` (no `limit`) and the comments into one list sorted by time. Activity has `at`, comments have `createdAt` and `editedAt`. The two keep distinct ids (`created`, `updated`, `<runId>:started`, comment ids). `taskActivity`'s limit of 5 and its newest-first order should not be used for the timeline.
3. **Author link**: keep `chatId` and `runId` through `mapActor` (`taskMapping.ts:35-37`) for backend agent comments. For a local run, resolve the run's chat with `chatOfRun` (`taskChats.ts`) and open it with `openChat`, falling back to `openRun`.
4. **Provider icon in the author line**: use `AgentMark` for an agent author, not `AgentAvatar`'s Layers. Keep `AgentAvatar` for a user author or a non-chat actor.
5. **Backend comment fetch**: `comments()` re-reads the whole task on each refresh. This is fine for now. Check that a comment-only change reaches `commentsRevision` for a backend Space (open question in section 4).
6. **Open questions for the design**: the composer's fixed height, the card background (chat-message tokens or the muted fill), and whether an agent's comment should show its provider mark in place of the Layers avatar.

## 7. What was not checked

- No code was edited and no tests or the app were run. The line numbers come from codegraph and from `rg`, and they are as of the working tree listed above.
- I did not read `DESIGN.md`, `packages/styles/AGENTS.md` or the token definitions. The token names above are the ones used in the code, not checked against the design system's token list.
- I did not check the screen: `Screen.tsx` and `ArchivedPanel` (which also renders `CommentsSection`, read-only) beyond the call sites.
- I did not check `archiveChat.ts` `openRun` (`:157`) beyond its name and call sites.
