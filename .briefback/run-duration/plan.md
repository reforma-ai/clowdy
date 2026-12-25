# Whole-tree run duration & pending work indicator

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Track total elapsed run duration across turns, steers, waits, and nested child threads/workflows per chat (`Chat.runTiming`), keep the left-panel and space green working dots alive across thread-notice/autopilot coordination windows (`Chat.workPending`), and display the live or last run timer in the Info panel's Context usage block without expanding its height.
**Approach:** Extend `@clowdy/protocol` (`ChatRunTiming`, `Chat.runTiming`, `Chat.workPending`, `ActivityChat.workPending`), maintain both fields transactionally inside the daemon alongside `ChatCompletions` (`apps/daemon/src/runs/completion.ts`) and message dispatch (`messages.ts`, `queue.ts`), and update `SummaryContext`, `InfoTab`, `AgentList`, and `ActivityStore` in `packages/app` with i18n copy in `packages/i18n`.
**Feature task:** `CLO-925`

**Decisions**

- **Waiting time:** Total wall-clock elapsed time (include waits such as `ask_user`, approvals, rate-limit pauses, and background waits) rather than pausing on user waits.
- **Run boundary & reset:** Starts when a user message starts work on an idle chat tree; keeps ticking across `steer`, `ask_user`, `threadNotice` wakeups, `autopilot` nudges, and active child threads/workflows; stops (`endedAt`) only when the orchestrator and all non-archived nested threads/workflows/pending coordination finish (or stop/fail with no remaining active tree work). Resets only on a user message (or `sendNow` of a non-compact queued user message) after the previous cycle settled. Standalone `chat.compact` from rest preserves the completed `runTiming`.
- **Info panel placement:** Integrated into the `Context usage` block's heading right slot (`summary` slot), replacing the static `Summarize` button without increasing footer height; `Compact context` / `Summarize` moves to an inline hover/focus action on the `Context usage` row (while `ContextRing` in the composer retains its `Summarize` button). When context is unavailable (e.g. Cursor or before first reading), render a compact single-line run timer row in the same footer slot.
- **Left-panel pending gap fix:** Expose `Chat.workPending` (true while the chat has pending `thread_notices`, `autopilot_pending`, unpaused `queue`, steer in flight, or active/pending-notice `workflow_runs`) so `AgentList` and `ActivityStore` keep showing the green working indicator during the 2-second `noticeWindowMs` / async autopilot gap after a sub-thread finishes.

**Assumptions**

- Migration 75 backfills `run_timing` for currently active chats (using `COALESCE(runs.active_since, runs.started_at, runs.created_at)`) and leaves historical finished chats without `runTiming` rather than showing partial-turn `activeSince` values.
- Worktree already contains unrelated user changes in `packages/app/src/features/changes/*`; leave those untouched and stage/commit only paths owned by this feature.

**Reuse:** `ChatCompletions` (`apps/daemon/src/runs/completion.ts`), `formatDuration` / `formatMessageTime` (`packages/app/src/shared/time.ts`), `useNow` (`packages/app/src/shared/useNow.ts`), `SummaryGroup` / `SummaryRow` (`packages/app/src/features/chats/SummaryRow.tsx`), `StatusDot` (`packages/app/src/shared/StatusDot.tsx`).

## Out of scope

- Pausing the timer during `waiting_user` or tracking per-subagent summed CPU time.
- Editing unrelated changes in `packages/app/src/features/changes/`.

## Stage 1 — Protocol & Daemon (`runTiming` and `workPending`)

**Depends on:** None.
**Stage task:** `CLO-926`

**This stage:** Add `ChatRunTiming`, `Chat.runTiming`, `Chat.workPending`, and `ActivityChat.workPending` to `@clowdy/protocol`, add SQLite migration 75 (`chats.run_timing`, `chats.work_pending`), and maintain them transactionally in the daemon so a chat's cycle timer never resets mid-cycle (across steers, `waiting_user`, `waiting_background`, `threadNotice` wakeups, `autopilot` nudges, or `chat.compact` from rest) and `workPending` bridges the `noticeWindowMs` and `autopilot_pending` gaps.

- [x] Complete
  - [x] Protocol types (`ChatRunTiming`, `Chat.runTiming`, `Chat.workPending`, `ActivityChat.workPending`)
  - [x] SQLite migration 75 and `db/chats.ts` / `domain/snapshots.ts` serialization
  - [x] Transactional tracking in `runs/completion.ts`, `runs/messages.ts`, `runs/queue.ts`, `runs/notices.ts`, `runs/autopilot.ts`
  - [x] Daemon unit/integration tests covering multi-turn, nested threads, notice window gap, stop/fail, and standalone compact

**Read**

- `packages/protocol/src/domain.ts`, `packages/protocol/src/events.ts`
- `apps/daemon/src/runs/completion.ts`, `apps/daemon/src/runs/messages.ts`, `apps/daemon/src/runs/queue.ts`, `apps/daemon/src/runs/notices.ts`, `apps/daemon/src/runs/autopilot.ts`
- `apps/daemon/src/db/chats.ts`, `apps/daemon/src/db/migrations.ts`, `apps/daemon/src/domain/snapshots.ts`

**Files**

- `packages/protocol/src/domain.ts` — `ChatRunTiming`, `Chat.runTiming`, `Chat.workPending`
- `packages/protocol/src/events.ts` — `ActivityChat.workPending`
- `apps/daemon/src/db/migrations.ts` — migration 75
- `apps/daemon/src/db/chats.ts` — `run_timing` / `work_pending` row mapping + helpers
- `apps/daemon/src/domain/snapshots.ts` — `work_pending AS workPending` in `activitySnapshot`
- `apps/daemon/src/runs/completion.ts` — maintain `run_timing` and `work_pending` in `beforeCommit`, `settle`, and `recover`
- `apps/daemon/src/runs/messages.ts`, `apps/daemon/src/runs/queue.ts`, `apps/daemon/src/runs/notices.ts` — ensure cycle start on user turn and immediate settlement notifications
- `apps/daemon/src/runs/completion.test.ts` — create: test suite for `ChatCompletions` + `runTiming` + `workPending`

**Done when:** Daemon tests prove `runTiming` spans initial prompt → thread spawns → `noticeWindowMs` gap → `threadNotice` wakeups → `steer` → `waiting_user` → final completion, preserves completed timing across standalone `chat.compact`, and keeps `workPending` true across the `noticeWindowMs` and `autopilot_pending` windows.
**Verify:** `bun test apps/daemon/src/runs/completion.test.ts --timeout 20000` plus existing daemon run tests and `bun run typecheck`.

## Stage 2 — App UI, i18n, and Left-panel Indicator

**Depends on:** Stage 1 (`CLO-926`).
**Stage task:** `CLO-927`

**This stage:** Add i18n strings (`en`, `ru`, `es`) and compile `@clowdy/i18n`, update `AgentList`, `agentTree.ts`, and `ActivityStore` to honor `chat.workPending` so the green dot stays visible during pending coordination gaps, and integrate the live/completed run timer into `SummaryContext` (`InfoTab`) without expanding its height while moving `Compact context` to a hover/focus row button.

- [x] Complete
  - [x] i18n strings + `@clowdy/i18n` build
  - [x] `AgentList.tsx` & `ActivityStore.ts` honoring `workPending`
  - [x] `SummaryBlocks.tsx`, `SummaryBlocks.module.css`, `InfoTab.tsx`, `InfoTab.module.css` displaying live/last run duration and hover/focus `Compact context`
  - [x] Fixture support (`fixtureData.ts` / `fixtureTransport.ts`) and Vitest tests (`SummaryBlocks.test.tsx`, `AgentListWorking.test.tsx`, `ActivityStore.test.ts`)

**Read**

- `packages/app/src/features/chats/InfoTab.tsx`, `packages/app/src/features/chats/SummaryBlocks.tsx`, `packages/app/src/features/chats/SummaryBlocks.module.css`
- `packages/app/src/features/agents/AgentList.tsx`, `packages/app/src/features/agents/agentTree.ts`, `packages/app/src/stores/ActivityStore.ts`
- `packages/app/src/shared/time.ts`, `packages/app/src/shared/useNow.ts`, `packages/app/src/shared/StatusDot.tsx`

**Files**

- `packages/i18n/messages/desktop/{en,ru,es}.json` — run timer labels/tooltips
- `packages/app/src/features/chats/SummaryBlocks.tsx` & `SummaryBlocks.module.css` — run timer badge in `Context usage` heading, hover/focus `Compact context` action on row, compact fallback when context is absent
- `packages/app/src/features/chats/InfoTab.tsx` & `InfoTab.module.css` — render footer when `hasContext || awaitingContext || hasRunTiming`
- `packages/app/src/features/agents/AgentList.tsx` & `packages/app/src/stores/ActivityStore.ts` — treat `workPending` as active working indicator
- `packages/app/src/daemon/fixtureData.ts` & `packages/app/src/daemon/fixtureTransport.ts` — fixture support for `runTiming` & `workPending`
- `packages/app/src/features/chats/SummaryBlocks.test.tsx`, `packages/app/src/features/agents/AgentListWorking.test.tsx`, `packages/app/src/stores/ActivityStore.test.ts` — Vitest coverage

**Done when:** Info panel displays live ticking duration during active runs and final duration after completion inside the `Context usage` block (and fallback footer without context) with `Compact context` accessible on hover/focus, and left-panel/space working dots remain green while `workPending` is true.
**Verify:** Focused Vitest suites in `packages/app`, `bun run lint` and `bun run typecheck`.

## Integrated verification and delivery

**Verify:** Stage 1 daemon tests + Stage 2 Vitest tests + `bun run typecheck` + `bun run lint` (and independent `review` thread).
**Evidence:** Independent review thread (`cht_01MAN6B7AP3BF106ZAXMQX1K9J`) identified 3 defects (recovery downtime included in `endedAt`, clipped focus ring on `span[tabindex=0]` in `.summary`, `workPending` blocking Archive/Delete via `isActiveThread`) and noted `settle()` scan cost; all 3 defects and the scan optimization were fixed and re-verified. Post-fix checks: `apps/daemon/test/run-timing.test.ts` (6/6), `apps/daemon/test/completion-upgrade.test.ts` (6/6), `apps/daemon/test/threads.test.ts -t "chat completion"` (11/11), `apps/daemon/test/queue.test.ts` + `autopilot.test.ts` (99/99), `packages/app` `SummaryBlocks.test.tsx` (83/83), `AgentListWorking.test.tsx` (51/51), `ActivityStore.test.ts` (38/38); `tsc --noEmit` across `protocol`, `i18n`, `daemon`, `app` (0 errors); Biome check on all 21 changed files (0 errors). Visual check not run (Visual review disabled).
**Delivery:** Committed on `clowdy/dev` (respecting `clowdy git pr-attribution`).
