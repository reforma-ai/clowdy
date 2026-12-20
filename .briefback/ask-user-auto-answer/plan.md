# Auto-Answer Timeout for `ask_user`

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Add a per-mode Grill auto-answer timeout (in minutes, with `0` waiting forever) that defaults Copilot to Grill ON with a 5-minute countdown, lets manual interaction cancel the countdown, and falls back cleanly when no option is marked recommended.
**Approach:** Extend `AutopilotPolicy` and `AutopilotPreferences` with `grillTimeoutMinutes`, enable Grill with 5-minute defaults in Copilot and Autopilot, drive per-question timers in `RunService` with a `autoAnswerAt` timestamp on `question` stream items plus a `run.cancelQuestionTimeout` command, and display the live footer countdown and auto-answered attribution in the desktop app.

**Decisions**

- Per-mode timeout lives under Grill in `AutopilotPolicy` / `AutopilotPreferences` (`grillTimeoutMinutes`: integer >= 0; `0` waits forever): Manual defaults to Grill ON and `0` min; Copilot defaults to Grill ON and `5` min; Autopilot defaults to Grill OFF and `5` min (applied when Grill is turned on).
- Manual interaction (picking an option, focusing/typing in the custom field, or opening/typing a note) cancels the countdown for that question via `run.cancelQuestionTimeout` so the timer never auto-submits an in-progress choice.
- On timeout, each sub-question selects its `recommended` options (all recommended labels joined with `', '` for `multiSelect`, first recommended label for single-select); if a sub-question has no recommended option, its answer instructs the agent to decide on its own.
- Auto-answered cards are labeled in the chat stream (`Auto-answered after N minutes`) and pass an auto-answer note in the tool result / durable prompt so the agent knows it continued via timeout.
- Approvals (`approval` items) always wait and never auto-decide.
- Daemon restart recovery for open question timers is not required (`setTimeout` in `RunService` plus `autoAnswerAt` on open `question` items is sufficient).

**Reuse:** `AutopilotConfigureDialog`, `RunService.ask` / `activateDurableQuestion` / `answerQuestion`, `QuestionPanel`, `AnsweredQuestion`

## Out of scope

- Auto-approving or auto-deciding permission requests (`approval` items)
- Rescheduling in-flight `ask_user` timers after a daemon restart

## Stage 1 — Protocol defaults and command contract

**Depends on:** None.

**This stage:** Extend `AutopilotPolicy`, `AutopilotPreferences`, `question` stream items, and daemon commands so per-mode Grill timeouts, auto-answer timestamps/attribution, and timeout cancellation are typed and validated across the protocol. Change Copilot (`safe`) default `grill` to `true` and set per-mode `grillTimeoutMinutes` defaults (`0` for `off`, `5` for `safe` and `full`).

- [x] Complete
  - [x] Add `grillTimeoutMinutes?: number` to `AutopilotPolicy` and `AutopilotPreferences`, defaulting to `0` (`off`) and `5` (`safe`, `full`), and switch `defaultAutopilotPolicy('safe').grill` to `true`
  - [x] Add `autoAnswerAt?: number`, `autoAnswered?: boolean`, and `autoAnsweredAfterMinutes?: number` to `question` `StreamItemBody`
  - [x] Add `run.cancelQuestionTimeout` command schema and backend workspace command entry
  - [x] Update protocol normalization/resolution helpers and tests

**Read**

- `packages/protocol/src/domain.ts` — existing `AutopilotPolicy` helpers and `StreamItemBody` `question` definition
- `packages/protocol/src/commands.ts` — `autopilotPolicySchema`, `autopilotPreferencesSchema`, and `run.cancelQuestion`
- `packages/protocol/src/backendWorkspace.ts` — forwarded workspace commands allowlist

**Files**

- `packages/protocol/src/domain.ts` — `AutopilotPolicy`, `AutopilotPreferences`, `defaultAutopilotPermissions`, `defaultAutopilotPolicy`, `preferencesFromAutopilotPolicy`, `resolveAutopilotPolicy`, `normalizeAutopilotPolicy`, `applyAutopilotLevel`, `StreamItemBody`
- `packages/protocol/src/commands.ts` — `autopilotPolicySchema`, `autopilotPreferencesSchema`, `commandSchema` (`run.cancelQuestionTimeout`)
- `packages/protocol/src/backendWorkspace.ts` — `FORWARDED_COMMANDS`
- `packages/protocol/src/commands.test.ts` — policy default and schema tests

**Done when:** Protocol unit tests and typecheck pass with `defaultAutopilotPolicy('safe').grill === true`, `grillTimeoutMinutes` defaults/roundtrips, and `run.cancelQuestionTimeout` validation.
**Verify:** `bun run --cwd packages/protocol test && bun run --cwd packages/protocol typecheck && bun run --cwd packages/protocol lint`
**Commits:** None yet.

## Stage 2 — Daemon timeout scheduling, resolution, and attribution

**Depends on:** Stage 1.

**This stage:** Persist `grillTimeoutMinutes` in `appSettings`, schedule and cancel per-question timers in `RunService` for both live and durable questions, auto-answer with recommended options or best-judgment fallback when a timer fires, and include auto-answer attribution in live tool results, durable resume prompts, and history summaries. Wire `run.cancelQuestionTimeout` in daemon commands.

- [x] Complete
  - [x] Preserve `grillTimeoutMinutes` in `normalizeAutopilotProfiles` (`apps/daemon/src/db/appSettings.ts`)
  - [x] Schedule/clear `questionTimers` in `RunService` on `ask`, `activateDurableQuestion`, `answerQuestion`, `cancelQuestion`, `withdrawQuestion`, `cancelPreparedQuestion`, and `abortAll`, setting/clearing `autoAnswerAt` on the question item
  - [x] Implement `cancelQuestionTimeout` and `autoAnswerQuestion` (resolving single-select, multi-select, and no-recommendation fallback, setting `autoAnswered` and `autoAnsweredAfterMinutes`)
  - [x] Include auto-answer attribution in `askUserTool` (`run-tools.ts`), durable resume prompt (`driver.ts`), and `history.ts`
  - [x] Wire `run.cancelQuestionTimeout` in `apps/daemon/src/commands/run.ts` and add focused daemon tests

**Read**

- `apps/daemon/src/runs/service.ts` — `ask`, `activateDurableQuestion`, `answerQuestion`, `cancelQuestion`, `withdrawQuestion`, `policyOf`
- `apps/daemon/src/runs/driver.ts` — durable question prompt building
- `apps/daemon/src/runs/run-tools.ts` — `askUserTool` result formatting

**Files**

- `apps/daemon/src/db/appSettings.ts` — `normalizeAutopilotProfiles`
- `apps/daemon/src/runs/service.ts` — `questionTimers`, `cancelQuestionTimeout`, `autoAnswerQuestion`, `ask`, `activateDurableQuestion`, `answerQuestion`, `cancelQuestion`, `withdrawQuestion`, `abortAll`
- `apps/daemon/src/commands/run.ts` — `run.cancelQuestionTimeout` handler
- `apps/daemon/src/runs/run-tools.ts` — live auto-answer note in tool response
- `apps/daemon/src/runs/driver.ts` — durable auto-answer prompt phrasing
- `apps/daemon/src/runs/history.ts` — history summary wording for auto-answered questions
- `apps/daemon/test/autopilot.test.ts` — update Copilot default assertions and cover `grillTimeoutMinutes`
- `apps/daemon/test/runs.test.ts` — test live/durable auto-answer, multi-select, no-recommendation fallback, `run.cancelQuestionTimeout`, and `run.answer` timer cleanup

**Done when:** Daemon tests verify live and durable auto-answer, fallback behavior without `recommended`, and timeout cancellation via `run.cancelQuestionTimeout` and manual `run.answer`.
**Verify:** `bun test apps/daemon/test/runs.test.ts apps/daemon/test/autopilot.test.ts apps/daemon/test/tools.test.ts --timeout 20000 && bun run --cwd apps/daemon typecheck && bun run --cwd apps/daemon lint`
**Commits:** None yet.

## Stage 3 — Desktop settings UI, question countdown, i18n, and fixture transport

**Depends on:** Stage 1, Stage 2.

**This stage:** Add the per-mode `Auto-answer after, minutes` input under Grill in `AutopilotConfigureDialog`, render the live countdown in the `QuestionPanel` footer that cancels via `run.cancelQuestionTimeout` upon any manual interaction, show the auto-answered label on settled cards in `AnsweredQuestion`, and update i18n messages, fixture transport, and frontend tests.

- [x] Complete
  - [x] Add localized messages in `packages/i18n/messages/desktop/{en,ru,es}.json` and rebuild `@clowdy/i18n`
  - [x] Add `Auto-answer after, minutes` setting row under Grill (shown when Grill is enabled for the active mode) in `AutopilotConfigureDialog.tsx` and preserve `grillTimeoutMinutes` in `chatModeMemory.ts`
  - [x] Show live countdown in `QuestionPanel.tsx` footer when `question.autoAnswerAt` is set, cancel timeout on manual option pick / custom text edit / note open or edit, and wire `onCancelTimeout` through `QuestionCard.tsx`, `StreamRow.tsx`, `StreamView.tsx`, and `ChatView.tsx`
  - [x] Show `Auto-answered after N minutes` label in `AnsweredQuestion` (`QuestionPanel.tsx`)
  - [x] Support `run.cancelQuestionTimeout` and `grillTimeoutMinutes` in `fixtureTransport.ts`, and update/add tests

**Read**

- `packages/app/src/features/chats/AutopilotConfigureDialog.tsx` — modal card layout and switch state
- `packages/app/src/stream/QuestionPanel.tsx` — footer layout, interaction handlers, `AnsweredQuestion`
- `packages/app/src/features/chats/ChatView.tsx` — `ownAnswer` / question action wiring
- `packages/app/src/daemon/fixtureTransport.ts` — `run.cancelQuestion` and `autopilotProfiles` handling

**Files**

- `packages/i18n/messages/desktop/en.json` — new desktop UI strings
- `packages/i18n/messages/desktop/ru.json` — Russian translations
- `packages/i18n/messages/desktop/es.json` — Spanish translations
- `packages/app/src/features/chats/chatModeMemory.ts` — `normalizePreferences`
- `packages/app/src/features/chats/AutopilotConfigureDialog.tsx` — timeout row under Grill
- `packages/app/src/features/chats/AutopilotConfigureDialog.module.css` — nested/input row styling
- `packages/app/src/features/chats/autopilotPolicyDisplay.ts` — optional timeout mention in summary
- `packages/app/src/stream/ownAnswerContext.ts` — `cancelTimeout` callback
- `packages/app/src/stream/QuestionPanel.tsx` — footer countdown, cancel-on-interact, auto-answered caption
- `packages/app/src/stream/QuestionPanel.module.css` — countdown and auto-answered caption styles
- `packages/app/src/stream/QuestionCard.tsx` — pass `cancelTimeout`
- `packages/app/src/features/chats/ChatView.tsx` — dispatch `run.cancelQuestionTimeout`
- `packages/app/src/daemon/fixtureTransport.ts` — handle `run.cancelQuestionTimeout`
- `packages/app/src/features/chats/AutopilotToggle.test.tsx` — update Copilot default assertions and test timeout input
- `packages/app/src/features/chats/chatModeMemory.test.ts` — update Copilot defaults and test `grillTimeoutMinutes`
- `packages/app/src/stream/QuestionPanel.test.tsx` — test countdown display, cancel on interaction, and auto-answered attribution
- `packages/app/src/features/chats/ChatView.test.tsx` — test `run.cancelQuestionTimeout` dispatch on interaction

**Done when:** Settings dialog edits per-mode timeout cleanly, open questions show a countdown in the footer that disappears and dispatches `run.cancelQuestionTimeout` on interaction, auto-answered cards show attribution, and UI/lint/typecheck pass.
**Verify:** `bun run --cwd packages/i18n build && bun run --cwd packages/app test src/features/chats/AutopilotToggle.test.tsx src/features/chats/chatModeMemory.test.ts src/stream/QuestionPanel.test.tsx src/features/chats/ChatView.test.tsx && bun run --cwd packages/app typecheck && bun run --cwd packages/app lint`
**Commits:** None yet.
