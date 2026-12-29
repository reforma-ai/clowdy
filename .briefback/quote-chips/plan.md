# Inline quote chips for Add to chat

Feature task: `CLO-1114`

## Settled decisions

- **Scope:** Apply inline quote chips to Add to chat from **Terminal**, **Files**, and **Changes** (keep `ComposerHandle.quote` / `SelectionReply` blockquotes for quoting chat messages unchanged).
- **Chip label:**
  - Terminal: active tab label + line range, e.g. `zsh (548-552)`, `zsh 2 (12-18)`, `buzz-api (40)`, with the Terminal icon.
  - Files and Changes: filename + line range, e.g. `App.tsx (12-20)`, `README.md (7)`, with `FileIcon`.
- **Inspect & click behavior:**
  - Hover preview only: tooltip showing the source header (terminal label or relative path + line range) and monospace snippet preview (capped to keep tooltips compact while preserving indentation).
  - Click opens the source:
    - Terminal chip: opens the Terminal side panel tab and selects the quoted `terminalId` session (switching side panel place if needed; shows a quiet toast `That terminal is no longer open` when the session no longer exists).
    - File chip: resolves the file in the current place and opens it in the Files tab at `quote.from` (matching `FileChip`).
- **Agent payload:** Each inline chip serializes as `` `quote:<id>` `` in message `text`, accompanied by structured `quotes: QuoteReference[]` on `chat.send`, `chat.edit`, `StreamItemBody` (`user`), and `QueuedMessage`. The daemon appends the full quoted snippets (source label/path, line range, safe code fence, truncation note if cut at `MAX_QUOTE_CHARS`) to the prompt delivered to the agent.

## Stages

- [x] **Stage 1 (`CLO-1115`): Protocol and daemon support for structured message quotes**
  - Owned paths: `packages/protocol/src/quotes.ts`, `packages/protocol/src/quotes.test.ts`, `packages/protocol/src/index.ts`, `packages/protocol/src/commands.ts`, `packages/protocol/src/domain.ts`, `apps/daemon/src/runs/messages.ts`, `apps/daemon/src/runs/queue.ts`, `apps/daemon/src/runs/edit.ts`, `apps/daemon/src/domain/queue.ts`, `apps/daemon/src/domain/chats.ts`, `apps/daemon/src/commands/chat.ts`, plus daemon tests.
  - Check: `packages/protocol` tests and `apps/daemon` quote tests pass; typecheck passes.

- [x] **Stage 2 (`CLO-1116`): Inline quote chips in composer, side panels, stream bubbles, queue, and edit** (depends on `CLO-1115`)
  - Owned paths: `packages/components/src/RichInput/types.ts`, `packages/app/src/features/chats/codeQuote.ts`, `packages/app/src/features/chats/composerBridge.ts`, `packages/app/src/features/chats/composerMentions.ts`, `packages/app/src/features/chats/attachmentReferences.ts`, `packages/app/src/features/chats/Composer.tsx`, `packages/app/src/features/chats/ComposerQueue.tsx`, `packages/app/src/features/chats/MentionChip.tsx`, `packages/app/src/features/chats/useAddToChat.ts`, `packages/app/src/features/chats/editSession.ts`, `packages/app/src/features/chats/useEditMessage.ts`, `packages/app/src/features/chats/ChatView.tsx`, `packages/app/src/features/terminal/TerminalTab.tsx`, `packages/app/src/stream/UserBubble.tsx`, `packages/app/src/stream/StreamRow.tsx`, `packages/app/src/stream/markdown/QuoteReferenceChip.tsx`, `packages/app/src/stream/markdown/QuoteReferenceChip.module.css`, `packages/app/src/stream/markdown/components/InlineCode.tsx`, `packages/app/src/daemon/fixtureTransport.ts`, plus tests.
  - Check: focused Vitest suites across `packages/app` and `packages/components` pass.

- [x] **Stage 3 (`CLO-1117`): Verification, code review, visual check, and commit** (depends on `CLO-1116`)
  - Independent `review` thread inspects the full diff and tests; fix any valid findings.
  - Visual check via fixture renderer (port 5300) + `apps/desktop/scripts/screenshot.ts` in light and dark themes: composer chips, `UserBubble` chips, and hover preview tooltip.
  - Run focused tests, `bun run lint`, `bun run typecheck`, then commit on the current branch (`clowdy/dev`).
