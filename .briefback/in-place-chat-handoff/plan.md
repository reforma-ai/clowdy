# Continue a chat across provider sessions

**Goal** Keep one chat and one visible history when changing providers or resuming a large idle context.

**Approach** Keep the chat and its orchestrator stream stable while starting a fresh provider session on the next user message. Hand over a bounded excerpt and a history reference through the previous message.

**Tasks** CLO-809

## Decisions

- Reuse the new-chat model picker in existing chats. A cross-provider pick is staged until the next message. A same-provider model pick continues to use the existing model-change command.
- Apply an explicit handoff at a turn boundary. A current answer must finish or be stopped before the handoff proceeds.
- Use a durable, muted stream divider before the message that starts the new session.
- Refresh automatically only when enabled and the latest known context exceeds the configured threshold. Use the provider's declared cache lifetime, or 30 minutes of inactivity when the provider declares none. Enable refresh by default with a threshold of 200,000 tokens. Claude's native idle compaction continues independently.
- Keep a single transcript, chat ID, worktree, task links, and message IDs. Provider-native rewind and fork points from an earlier session cannot be used in the new session.
- Treat excerpts as historical reference and cap their size. Reuse the history tools with the previous message as an exclusive boundary for new turns. The tools check access and allow legitimate updates to earlier question cards.

## Stage 1 — Switch providers in the existing chat

**Tasks** CLO-736

**Depends on** None.

- [x] Complete
  - [x] The daemon starts a fresh provider session on send without duplicating chat or history.
  - [x] The composer stages a cross-provider pick and the stream displays the transition.
  - [x] Focused checks cover history access, repeated switches and recoverable failures.

**Read** `research/index.md`, `apps/daemon/AGENTS.md`, and `packages/components/AGENTS.md`.

**Files** `packages/protocol/src` for send and stream contracts, `apps/daemon/src/runs` and `apps/daemon/src/commands/chat.ts` for the transaction and session lifecycle, and `packages/app/src/features/chats` and `packages/app/src/stream` for the picker and divider.

**Done when** The next message reaches the selected provider with bounded history in the same existing chat.

**Verify** Focused daemon and app tests and affected package type checks.

**Commits** `43f516f52` switches providers within a conversation. Daemon chat model, edit, and fork suites passed with 109 checks. Four handoff cases passed again after the history reference was updated. ComposerModel, ModelPicker, ComposerRenderCount, app handoff, app fork, protocol command, and focused divider checks passed. App, protocol, and daemon type checks passed. The broader StreamView suite reported a separate question callback assertion failure. Live visual behavior and real provider sessions were not exercised.

## Stage 2 — Renew a large idle session on send

**Tasks** CLO-737

**Depends on** Stage 1.

- [x] Complete
  - [x] Add the toggle and editable threshold in chat settings.
  - [x] A qualifying send uses the same session handoff and the stream shows a context refresh.
  - [x] An updated context reading after native compaction prevents renewal below the threshold.

**Read** `apps/daemon/src/runs/driver.ts`, `packages/app/src/features/settings/ChatPage.tsx`, and `packages/app/src/features/chats/ConversationView.tsx`.

**Files** The existing chat settings, send command, and shared handoff from Stage 1.

**Done when** Sending from an eligible idle chat starts exactly one fresh session, with native idle compaction operating independently.

**Verify** Focused settings, daemon context and session handoff tests.

**Verification** All 48 daemon context checks, 143 app checks for settings, composer, remote transport and handoff, and 71 protocol command checks passed. Affected package types and changed-file Biome checks passed. Independent review verified that a cold large send can refresh while native compaction is unfinished, and that a completed compaction or a reading under the threshold preserves the session. Remote use requires updated server and worker versions. Live provider calls and visual behavior were not exercised.

**Commits** Recorded on CLO-737.
