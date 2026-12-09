# CLO-723 — Private chats attached to shared tasks

Tested state: base `fe3f9b188` plus the uncommitted changes listed below (2026-12-09). Not committed; the parent integrates.

## Decisions applied

- Visibility (`private` / `team`) is a property of the backend chat, independent of backend and machine.
- Desktop's new routed chat form sends `visibility: 'private'` unless the member picks Team. The backend API default stays `team` for existing clients and tests.
- Only the creator shares a private chat (`POST /v1/spaces/:space/chats/:chat/share`), after a confirmation that says the earlier messages become readable and that it cannot be undone. One way only.
- `GET /v1/spaces/:space/tasks/:task/chats` lists chats linked to a task (`chat_tasks`) or holding its live claim. Readable chats come with ID, title, machine and state; another member's private chat comes only as creator, state, run status and whether it holds the claim.
- The task panel of a shared Space lists these rows. A readable row opens the shared chat screen on that chat; a private row of someone else has no action.

## Files

Backend and contract: `packages/protocol/src/backend.ts`, `apps/daemon/src/backend/chats.ts`, `apps/daemon/src/backend/tasks.ts`, `apps/daemon/src/backend/server.ts`, `apps/daemon/src/backend/README.md`, `apps/daemon/test/backend-chat-visibility.test.ts` (new).

Desktop: `features/backends/SharedChatStart.tsx`, `SharedHistory.tsx`, `linkedSharedChats.ts`, `taskSource.ts`, `taskChatActivity.ts` (new), `SharedChat.test.tsx`, `SharedChatVisibility.test.tsx` (new); `features/tasks/DetailPanel.tsx`, `SharedTaskChats.tsx` (new), `SharedTaskChats.test.tsx` (new); all under `apps/desktop/src/renderer/`.

## Checks

| Command | Result |
| --- | --- |
| `bun test test/backend-chat-visibility.test.ts test/backend-chats.test.ts test/backend-tasks.test.ts --timeout 20000` (apps/daemon) | exit 0, 26 pass |
| `bunx vitest run` SharedChatVisibility, SharedChat, SharedHistory, taskSource, SharedTaskChats, referenceOptions, ReferencesSection (apps/desktop) | exit 0, 7 files, 79 tests |
| `bun run typecheck` apps/daemon, apps/desktop | exit 0, exit 0 |
| `bunx biome check` on the 15 changed files | exit 0 |
| Independent defensive review (separate sub-agent) | Passed, no in-scope defects; one pre-existing exposure below |

Policy tests cover: creator shares and the team then reads earlier history; non-creator member gets 404 on someone else's private chat; outsider 403; other Space 404; worker credential refused; removed member refused; repeat share idempotent; task activity omits ID, title, machine and transcript of another member's private chat; claim-only chats are listed; Spaces stay isolated.

Not checked: live Electron UI, real routed chats on paired machines, the full suite.

## Remaining limits

- **Local chats cannot link to backend tasks.** In a linked project, an ordinary local chat's agent uses the backend task tools with its local chat ID; `task_link` and `task_claim` are refused because the chat is not a backend chat pinned to that machine. Local behavior is unchanged and the error is explicit. Showing local chat activity on a shared task would need a new contract: the worker registering a local chat as a private backend chat record (metadata only, no routing or transcript). Product decision needed.
- **Pre-existing:** `BackendTask.claim` (`chatId`, `actor`) and `BackendTask.locations` (`chatId`, `runId`, `path`, `prUrl`) are returned to every member, including for another member's private chat. No title or text, and the ID opens nothing (404), but it is more than the minimal activity. Redacting them for unreadable chats changes the shared `BackendTask` contract used by the board's claim chip and by worker tools.
- A private chat that runs on another member's machine is executed by that machine, so its owner can see it locally. Visibility governs backend reads, not the executing machine.
- Starting a chat from a shared task in Desktop is still unsupported (existing `start` capability), so task links come from agents' claims and `task_link`.
