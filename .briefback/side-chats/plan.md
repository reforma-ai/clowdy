# Side chats

**Goal:** Let users ask about a message in an independent side chat and return to its source.

**Decisions**

- Open side chats in a large resizable floating window, dockable in the right panel, with shared closable tabs.
- Start from selected text or an assistant answer. Show a reply card, leave the input empty and use the source chat's worktree and agent settings.
- Start a new session. The source card carries the chat and message identity; the agent can read the source message and current history without a frozen boundary.
- Keep ordinary selection quotes editable and support multiple quotes. New whole-message replies and side-chat source cards navigate to their sources; old quotes need no migration.
- Keep queues and other chat interactions in a simplified composer without model selection or the lower control line.

**Reuse:** `chat.create`, `chat.send`, `chat_field`, `chat_read`, `Composer`, `ConversationView`, `ReplyCard`, `TabStrip`, `SidePanelLayout` and the existing chat journals.

The stages were implemented and reviewed together because they share the composer, stream and source-reference contracts.

## Stage 1 — Durable source references

**Depends on:** None.

Carry a source chat and message reference with a reply through the composer, send command, queue and stored message. Let the agent read the exact source and live history. Render new reply cards and navigate to their source, including a loaded or missing source. Preserve ordinary inline quotes and legacy messages.

- [x] Complete
  - [x] References survive sending, queueing, retries and reloads
  - [x] New reply cards navigate to the original message
  - [x] The agent receives an actionable live source reference

**Files:** `packages/protocol/src/commands.ts`, `packages/protocol/src/domain.ts`, `apps/daemon/src/commands/chat.ts`, `apps/daemon/src/runs/messages.ts`, `apps/daemon/src/runs/queue.ts`, `apps/daemon/src/domain/queue.ts`, `apps/desktop/src/renderer/features/chats/Composer.tsx`, `apps/desktop/src/renderer/features/chats/ReplyCard.tsx`, `apps/desktop/src/renderer/stream/StreamRow.tsx`, `apps/desktop/src/renderer/stream/StreamView.tsx`, and focused tests at these interfaces.

**Done when:** A new whole-message reply persists its source and opens the right message; source access remains live.
**Verify:** Focused daemon and desktop tests plus an isolated application check.
**Commits:** See the implementation commit in the branch history.

## Stage 2 — Side chat window

**Depends on:** Stage 1.

Create independent side chats in the source worktree from selected text or an assistant answer. Show their common tabs in a large floating window with a rail toggle, close controls, resizing, dock and undock. Reuse chat interaction and queue behavior with a simplified composer. Keep unsent work and active runs across presentation changes and switching chats.

- [x] Complete
  - [x] Selection and assistant actions open a side-chat draft with a linked source card
  - [x] Floating and docked views retain the same tabs, drafts and runs
  - [x] The rail toggle and a conflict-checked shortcut show and hide the window

**Files:** `apps/desktop/src/renderer/stream/SelectionReply.tsx`, `apps/desktop/src/renderer/stream/selectedMessage.ts`, `apps/desktop/src/renderer/stream/MessageActions.tsx`, `apps/desktop/src/renderer/features/chats/ChatView.tsx`, `apps/desktop/src/renderer/features/chats/Composer.tsx`, `apps/desktop/src/renderer/features/sidePanel/SidePanel.tsx`, `apps/desktop/src/renderer/features/sidePanel/SidePanelRail.tsx`, `apps/desktop/src/renderer/stores/UiStore.ts`, `apps/desktop/src/renderer/shell/Shell.tsx`; create a side-chat feature beside `features/chats` for window and tab state, which has no existing owner.

**Done when:** The complete user flow works in an isolated candidate, including navigation back to a different source chat.
**Verify:** Focused tests and isolated Electron checks for keyboard resizing, docking, tabs, sending, queues and navigation. Physical pointer resizing and real providers were not checked.
**Commits:** See the implementation commit in the branch history.

## Follow-up — Window creation and dismissal

Create a blank side chat on first opening and from the window, in the currently displayed chat's worktree or the space's main folder when there is no current chat. Wait for a worktree that is still being prepared. Preserve drafts when the floating window closes on Escape or an outside click, and give menus and dialogs priority. Use the editor panel's corner shape, a 480 × 736 default size and the synced Dock and Undock icons.

**Verify:** Focused desktop tests, typecheck and Biome; isolated Electron fixture for the automatic composer and window appearance. Real providers and physical pointer interaction were not checked.
