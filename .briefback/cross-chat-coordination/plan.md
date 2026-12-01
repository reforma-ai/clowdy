# Cross-chat coordination

> Keep this plan current. Complete a stage only after verification, review and commit.

**Goal:** Let agents discover, inspect and message chats in their space and use a reference to hand work to a new chat.

**Decisions**

- Search, status checks and reading are on demand; messages do not create subscriptions or require replies.
- Keep access within the space and preserve existing thread behavior.
- Read conversations in bounded, searchable portions, including oversized messages; do not expose private reasoning or tool output.
- Hand off with a chat reference, not a Markdown attachment; preserve the selected answer boundary, draft contents, worktree and provider choice.
- Archived source chats remain readable, including after a handoff is created. Preserving history after deletion is not required; report missing or changed content honestly.

**Reuse:** `apps/daemon/src/runs/chat-tools.ts`, `apps/daemon/src/db/items.ts`, `apps/desktop/src/renderer/features/chats/handoff.ts`, composer mention support, and the existing CLI and desktop test harnesses.

## Stage 1 — Find and contact chats

**Task:** CLO-366. **Status:** Done.

Discovery and explicit fire-and-forget messaging were integrated at `c383be46`. The isolated CLI tests and independent review passed. The integrated affected build, lint, typecheck and tests exited 0, 13 tasks passed; desktop files unrelated to this stage changed during the long run, so its exact desktop input is uncertain. Real providers and manual desktop flow were not checked. Stage 1 was pushed on `kachurun/find-and-contact-chats`; it was not merged into the running checkout.

## Stage 2 — Read another chat

**Depends on:** Stage 1. **Task:** CLO-367.

- [x] Bounded read and search support long messages without losing access to omitted content
- [x] A caller can read through a selected handoff point; source changes and missing chats are reported honestly
- [x] Verify, review and commit

**Files:** `apps/daemon/src/runs/chat-tools.ts`, `apps/daemon/src/db/items.ts`, daemon CLI and tests, system-skill guidance.
**Done when:** An agent can find and retrieve relevant parts of a same-space conversation without flooding its context or altering the source.
**Verify:** Focused daemon integration tests, including oversized content, Unicode, pagination, selected boundary and cross-space access.
**Commits:** `07602a9c`, `9740d0a2`: daemon reader and checkpoint; independent review: 107 focused tests, daemon typecheck and Biome passed. The desktop-to-daemon checkpoint parity remains for Stage 3.

## Stage 3 — Hand off by reference

**Depends on:** Stage 2. **Task:** CLO-370.

- [x] Insert a chat mention and handoff boundary instead of a transcript attachment
- [x] Preserve source answer, destination draft, provider and worktree behavior
- [x] Verify, review and commit

**Files:** `apps/desktop/src/renderer/features/chats/handoff.ts`, composer mention and handoff tests; daemon or protocol only as required by the shared reading contract.
**Done when:** A new chat can continue from the requested point through the common bounded reader without an uploaded transcript.
**Verify:** Focused desktop and daemon tests, isolated desktop handoff and integrated affected checks.
**Commits:** `69fbbe7c`, `634f49c4`, integrated as `a9c1e4fd`; integrated desktop tests (38) and daemon CLI tests (34) passed. Isolated Electron fixture and daemon checkpoint parity passed on the stage branch; packaged app and real providers remain unchecked.

## Stage 4 — Download a chat

**Depends on:** Stage 3. **Task:** CLO-371.

Add a Download action to the chat menu and reuse the transcript code. Export Markdown with each stored tool call in chronological order inside a collapsible HTML details section, including available input, state, result and error. Long downloads must not inherit the attachment size limit; retain existing provider truncation markers.

- [x] Settle format and content
- [x] Save the selected chat from its menu
- [x] Verify, review and commit

**Files:** `apps/desktop/src/renderer/features/agents/` — chat menu; `apps/desktop/src/renderer/features/chats/handoff.ts` or its extracted transcript helper — reusable export; desktop save infrastructure and focused tests as identified.
**Done when:** A person can save a useful export of the selected chat from the requested menu.
**Verify:** Focused desktop tests and isolated desktop save flow, including long histories and cancellation.
**Commits:** `89f2df64`, integrated as `53db022a`; clean integrated serial gate passed (13/13 tasks; 3036 daemon and 6721 desktop tests). macOS native Save and Cancel checked in an isolated Electron fixture. Windows and packaged app startup not checked.
