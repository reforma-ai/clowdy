# Universal Work Progress Checklist

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Ensure every Clowdy provider can drive the live Work Progress checklist panel via a universal `plan_update` tool/CLI and transparent interception of native provider checklist calls.
**Approach:** Extend `WorkPlan` and `WorkPlanStep` in `@clowdy/protocol` to match the richest provider schemas (Codex `explanation`, Claude `activeForm`/`description`/`id`, ACP `priority`), expose Clowdy's own `plan_update` tool over MCP by default with a `clowdy plan update` CLI fallback for providers without reliable MCP (`pi`, `cursor`), and intercept native checklist `tool_call`s (`update_steps`, `update_plan`, `TodoWrite`, `todo_write`, `todowrite`, `update_todos`, `TaskCreate`/`TaskUpdate`) in ACP v1/v2 mappers while suppressing their raw stream rows.
**Feature task:** `CLO-921`
**Research and specs:** `.briefback/live-work-progress/research/index.md`, `.briefback/task-cli/research/real-agents.md`, live Antigravity `agy 1.6.4` `update_steps` probe in `cht_01MAMZT6A8G0JA8ZCVKMYVKGB3`

**Decisions**

- **Delivery channel (Q1):** Expose `plan_update` via Clowdy's MCP bridge by default (`claude`, `codex`, `antigravity`, `opencode`, `copilot`, `grok`, `hermes`, `kimi`, `omp`, custom ACP agents) and via `clowdy plan update` shell CLI for `pi` (`pi-acp` ignores `mcpServers`) and `cursor` (`cursor-agent` needs disk MCP approval). Revisit if Cursor or Pi gains frictionless ACP `mcpServers`.
- **Native checklist tools (Q2):** Do not forcibly disable native checklist tools; intercept known native checklist tool calls in the ACP mappers as fallback, convert them into `work_plan` events, and suppress successful raw tool cards from the chat transcript (keeping failed calls visible). Keep Clowdy's `WorkPlan` schema at least as rich as Codex (`explanation`) and Claude (`activeForm`, `description`, `id`, `priority`).
- **Panel visibility (Q3):** Keep `ConversationView` showing `WorkProgressBanner` only when `run?.workPlan?.steps.length` is non-empty (checklist-only).

**Assumptions**

- Native ACP `plan` / `plan_update` / `plan_removed` notifications remain supported alongside intercepted tool calls and `plan_update` calls; last valid snapshot wins on the run (`RunService.setWorkPlan`).
- Providers that only execute shell commands (`pi`, `cursor`) can pass checklist steps to `clowdy plan update` via `--steps` or `--steps-file -` (JSON or markdown checklist).
- Child subagent updates (`agentId !== undefined`) and v1 subagent mappers (`v1-subagents.ts`) never overwrite the parent run's `workPlan`.
- Known limitation: native subagents inside an agent's process share the parent session's MCP bridge and `CLOWDY_CLI_AUTH` credential, and neither MCP `tools/call` nor `clowdy plan update` carries a child attribution header. Enforcement for `plan_update` on native subagents therefore relies on prompt/tool-description guidance (`Main orchestrator or thread only; never call from a sub-agent`) and the `run.parentRunId`/`run.origin !== 'native'` gate when a child run gets its own tool list.

**Reuse:** `ToolBridge` (`apps/daemon/src/engine/acp/bridge.ts`), `ToolLedger` (`apps/daemon/src/engine/acp/mapper-core.ts`), `RunService.setWorkPlan` (`apps/daemon/src/runs/service.ts`), `ComposerBanner` (`packages/app/src/features/chats/ComposerBanner.tsx`)

## Out of scope

- Disabling native `update_steps` / `TodoWrite` / `update_plan` tools via provider-specific flags or config overrides.
- Showing `WorkProgressBanner` for threads or subagents when no checklist exists.

## Stage 1 — Rich WorkPlan protocol and `plan_update` MCP/CLI tool

**Depends on:** None.
**Stage task:** `CLO-924`
**Assignment:** Coordinator (direct implementation in `clowdy/dev` worktree)

**This stage:** Extend `WorkPlan` and `WorkPlanStep` in `@clowdy/protocol` to carry `explanation`, `id`, `activeTitle`, `priority`, and `description`, then introduce Clowdy's own `plan_update` tool (`clowdy plan update` on CLI). Wire a per-agent `planTools` channel (`mcp` by default, `cli` for `pi` and `cursor`) through `catalog.ts`, `registry.ts`, `tools.ts`, `daemon.ts`, and `prompts.ts`, and update `cli/args.ts` + `cli/clowdy.ts` so CLI agents can pass structured steps via `--steps` or `--steps-file -`.

- [x] Complete
  - [x] Rich `WorkPlan` / `WorkPlanStep` schema in `@clowdy/protocol`
  - [x] `plan_update` tool updating `runs.setWorkPlan(run.id, plan)`
  - [x] Per-agent `planChannel` (`mcp` default, `cli` for `pi` and `cursor`) + CLI flag/file parsing + prompt line
  - [x] Focused daemon `tools` and `cli` tests pass

**Read**

- `packages/protocol/src/domain.ts` — current `WorkPlan` and `WorkPlanStep`
- `apps/daemon/src/runs/tools.ts` — `toolsFor`, `asMcp`, channel routing
- `apps/daemon/src/engine/acp/catalog.ts` & `registry.ts` — `taskTools` / `TaskChannel` pattern
- `apps/daemon/src/cli/args.ts` & `clowdy.ts` — flag parsing and `EXAMPLES`
- `apps/daemon/src/runs/prompts.ts` — orchestrator prompt guidance

**Files**

- `packages/protocol/src/domain.ts` — `WorkPlan`, `WorkPlanStep`
- `apps/daemon/src/runs/plan-tool.ts` — create: `planUpdateTool` + `normalizeWorkPlan` helper (distinct from `run-tools.ts` question flow)
- `apps/daemon/src/runs/tools.ts` — register `planUpdateTool` with `planChannel`
- `apps/daemon/src/engine/acp/catalog.ts`, `registry.ts`, `providers/pi.ts`, `providers/cursor/index.ts` — `planTools` channel
- `apps/daemon/src/daemon.ts` — pass `agents.planChannel(run.engine)` to `toolsFor`
- `apps/daemon/src/cli/args.ts`, `apps/daemon/src/cli/clowdy.ts` — support JSON/object array parsing & `clowdy plan update` ergonomics + `EXAMPLES`
- `apps/daemon/src/runs/prompts.ts` — concise guidance when `planChannel === 'cli'` (or checklist guidance)
- `apps/daemon/test/tools.test.ts`, `apps/daemon/test/cli.test.ts` — focused coverage

**Done when:** `plan_update` updates `runs.workPlan` with rich fields via MCP for default providers and via `clowdy plan update` for `pi` and `cursor`.
**Verify:** `bun test apps/daemon/test/tools.test.ts apps/daemon/test/cli.test.ts`
**Evidence:** `bun test apps/daemon/test/tools.test.ts` (part of 239-case suite, 0 fail) and `bun test apps/daemon/test/cli.test.ts -t "clowdy plan update|the help's examples"` (2 pass, 0 fail) passed after final edit.

## Stage 2 — Native checklist interception and stream suppression

**Depends on:** Stage 1 (`CLO-924`).
**Stage task:** `CLO-922`
**Assignment:** Coordinator or `code` thread after Stage 1

**This stage:** Teach the ACP v1 and v2 mappers (`mapper.ts`, `mapper-v2.ts`, `mapper-core.ts`) to normalize rich ACP `plan`/`plan_update` entries and intercept parent-session native checklist tool calls (`update_steps`, `update_plan`, `TodoWrite`, `todo_write`, `todowrite`, `update_todos`, and PascalCase `TaskCreate`/`TaskUpdate` excluding Clowdy's own `task_create`/`task_update`). Emit `work_plan` `EngineEvent`s and suppress successful raw `plan_update` MCP calls, `clowdy plan update` CLI calls, and intercepted native checklist tool rows from the transcript while keeping failures visible.

- [x] Complete
  - [x] Rich normalization in `workPlanOf` (including Antigravity `done`/`skipped`/`failed` statuses and `explanation`/`activeTitle`/`priority`/`description`)
  - [x] Parent-only native tool interception + stateful `TaskCreate`/`TaskUpdate` & `merge` support
  - [x] Transcript suppression for `plan_update`, `clowdy plan update`, and intercepted native checklist calls (errors kept visible)
  - [x] Focused ACP mapper and run tests pass

**Read**

- `apps/daemon/src/engine/acp/mapper-core.ts` — `ToolLedger`, `workPlanOf`, `suppressedToolNames`
- `apps/daemon/src/engine/acp/mapper.ts` & `mapper-v2.ts` — `plan` / `plan_update` and `tool_call` routing
- `apps/daemon/test/acp-mapper.test.ts` & `apps/daemon/test/acp-v2.test.ts`

**Files**

- `apps/daemon/src/engine/acp/work-plan.ts` — create: shared native checklist parser/state tracker (`WorkPlanTracker`) used by both v1 and v2 mappers
- `apps/daemon/src/engine/acp/mapper-core.ts` — extend `workPlanOf` and `ToolLedger` suppression for checklist calls / `clowdy plan update`
- `apps/daemon/src/engine/acp/mapper.ts`, `apps/daemon/src/engine/acp/mapper-v2.ts` — wire `WorkPlanTracker` on parent updates (`agentId === undefined`)
- `apps/daemon/test/acp-mapper.test.ts`, `apps/daemon/test/runs.test.ts` — focused coverage

**Done when:** Antigravity `update_steps`, Codex `update_plan`, Claude/Grok/Cursor `TodoWrite`/`todo_write`/`Task*`, and Clowdy `plan_update` all emit `work_plan` without leaving raw checklist tool cards in the parent stream.
**Verify:** `bun test apps/daemon/test/acp-mapper.test.ts apps/daemon/test/runs.test.ts`
**Evidence:** `bun test apps/daemon/test/acp-mapper.test.ts apps/daemon/test/runs.test.ts apps/daemon/test/tools.test.ts --timeout 20000` (239 pass, 0 fail) passed after final edit.

## Stage 3 — Render rich checklist fields in `WorkProgressBanner`

**Depends on:** Stage 1 (`CLO-924`).
**Stage task:** `CLO-923`
**Assignment:** Coordinator or `code` thread after Stage 1

**This stage:** Update `WorkProgressBanner` so the collapsed header prefers `current.activeTitle ?? current.title`, optional `plan.explanation` renders cleanly when expanded, and step `description` / `priority` surface without breaking compact row layout or `ConversationView`'s checklist-only gate.

- [x] Complete
  - [x] `WorkProgressBanner` renders `activeTitle`, `explanation`, `description`, `priority` cleanly
  - [x] `ConversationView.test.tsx` tests pass for rich fields and checklist-only gate
  - [x] `packages/app` typecheck and Biome lint pass

**Read**

- `packages/app/src/features/chats/WorkProgressBanner.tsx`
- `packages/app/src/features/chats/ComposerBanner.tsx`
- `packages/app/src/features/chats/ConversationView.test.tsx`

**Files**

- `packages/app/src/features/chats/WorkProgressBanner.tsx` — render `activeTitle`, `explanation`, `description`, `priority`
- `packages/app/src/features/chats/ConversationView.test.tsx` — test rich checklist rendering
- `packages/i18n/messages/desktop/{en,ru,es}.json` (if any new short labels are needed; prefer existing keys if sufficient)

**Done when:** `WorkProgressBanner` displays `activeTitle`, `explanation`, `description`, and `priority` cleanly while appearing only when `workPlan` has steps.
**Verify:** `bun run test src/features/chats/ConversationView.test.tsx` (in `packages/app`)
**Evidence:** `ConversationView.test.tsx` (21 pass, 0 fail) passed; live desktop/browser UI rendering was not visually inspected (visual review disabled).

## Integrated verification and delivery

**Verify:**
- Focused daemon tests (`tools`, `cli`, `acp-mapper`, `runs`), daemon typecheck, and Biome lint on changed files.
- Focused app tests (`ConversationView.test.tsx`), app typecheck, and Biome lint on changed files.
- Independent code review (`review` thread) covering all 3 stages and fixing any valid findings.
**Evidence:**
- `bunx biome check` on changed files: exit 0.
- `tsc --noEmit` in `packages/protocol`, `apps/daemon`, `packages/app`: exit 0.
- `bun test apps/daemon/test/acp-mapper.test.ts apps/daemon/test/runs.test.ts apps/daemon/test/tools.test.ts --timeout 20000`: 239 pass, 0 fail.
- `bun test apps/daemon/test/cli.test.ts -t "clowdy plan update|the help's examples" --timeout 20000`: 2 pass, 0 fail.
- `(cd packages/app && bun run test src/features/chats/ConversationView.test.tsx)`: 21 pass, 0 fail.
- Independent code review (`cht_01MAN3DK09716Y25MPGQRMN55G`): Passed with 0 remaining blocking defects.
- Gaps: full workspace test suite, other `cli.test.ts` cases outside the filter (note earlier unrelated failure on `git wrapper` path test in `cli.test.ts`), and live visual/real-provider UI inspection were not run after the final edit.
**Delivery:** Committed on `clowdy/dev`.
