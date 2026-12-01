# Durable multi-agent workflows

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** an agent can write a workflow script in the Claude Code and BB format, start it, and Clowdy runs it durably: every `agent()` call is a worker chat, finished calls survive a restart, and the run can be inspected, stopped and resumed.
**Approach:** a pure script engine (literal `meta`, QuickJS sandbox, schema subset, replay key) sits under a `WorkflowService` that owns runs and calls in SQLite and talks to the rest of the daemon only through a `WorkflowHost` interface (`apps/daemon/src/workflows/host.ts`). A `workers.ts` host implements it over chats and runs; tools, the `clowdy workflow` command and read routes expose it; two skills teach the format and when to use it.

Spec: [spec.md](spec.md). Research: [research/format.md](research/format.md), [research/when.md](research/when.md), [research/index.md](research/index.md). Task: `CLO-283`.

**Decisions** (all settled in the spec; sections in brackets)

- The format is the one Claude Code's `Workflow` tool and BB's workflows plugin share: a JS file with a literal `meta`, the globals `agent`, `pipeline`, `parallel`, `phase`, `log`, `args`, `budget`, `workflow`; no filesystem, shell, network, import, clock or randomness [3].
- The sandbox is QuickJS (WASM): `quickjs-emscripten-core` and `@jitl/quickjs-singlefile-cjs-release-sync`, both `0.32.0`, pinned exactly as the daemon pins its other dependencies. Added without asking the user because the task forbade questions; BB uses the same pair and the single-file variant needs no sidecar file. No `acorn`, no `ajv`: the literal `meta` has a small hand-written parser, and the schema subset has a hand-written validator [3.1, 3.4].
- `agent()` rejects on a failed call; `parallel` and `pipeline` turn a rejection into `null` [3.2, 3.6].
- A worker is an ordinary thread of the origin chat (decided by the user, 2026-12-01: no hidden root chats; the run interface comes later, BB's run panel is the reference), marked `workflowRunId` and `workflowCall`, in autopilot. The marker only removes its thread notices to the origin (the origin is told once, when the run ends), exempts it from `maxThreads` and `maxActiveThreads`, and keeps it out of `thread_list` unless asked. Its system prompt carries a short worker frame, not the `thread` skill [5.1].
- The origin is told once when the run ends, by a message whose source is `{ kind: 'workflow' }` [4.3].
- Replay key: SHA-256 over prompt, resolved selection and mode, isolation, schema and the protocol version; no chain to the previous call. A call's identity is its key plus its occurrence among calls with that key, so it does not depend on the order in which concurrent answers arrive (a later `pipeline` stage is invoked in completion order, which differs in a replay). Restart of the same run replays every recorded success by identity; resume of a finished run replays only while nothing has run live yet [6.2 to 6.4].
- A call interrupted by a restart runs again with a note by default; `onRestart: 'fail'` makes it fail instead. A succeeded call is never run again by a restart. Effects are at least once, never undone [6.5].
- Cancel records first, then stops workers; it does not undo effects [7].
- Workers have the origin's authority and cannot ask the user [8].
- Limits live in the daemon configuration and are copied into each run [4.2].

**Reuse:** `ThreadService.spawn` and `createThreadChat` (`apps/daemon/src/runs/threads.ts`) for engine and role resolution and worktrees; `sendMessage` (`runs/messages.ts`); `Store.tx`, `emit`, `subscribe` (`store.ts`); `RunService.cancel`, `runs.onOrchestratorStatus` (`runs/service.ts`); `defineTool` (`runs/tool-kit.ts`); `ScriptEngine` and `startHarness` (`test/helpers.ts`).

## Out of scope

- The interface that shows a running workflow (cards, panel, status strip): a separate task. The only client change here is what keeps the app compiling and the sidebar free of worker chats.
- Starting a workflow from a schedule or a trigger (`CLO-282`, `CLO-285`), remote machines (`CLO-280`), a workflow editor.
- Exactly-once effects, compensation, token budgets, retention sweeps, workflows bundled with Clowdy.
- Settings screens for the limits; they are daemon configuration.

## Shared contracts

Stages that run side by side agree on these; a stage that must change one tells the orchestrator first.

- `apps/daemon/src/workflows/types.ts` and `host.ts` (written with this plan): `JsonValue`, `JsonSchema`, `WorkflowMeta`, `AgentOptions`, `WorkflowLimits`, states, `WorkflowHost`, `WorkerRequest`, `WorkerOutcome`, `RunNotice`.
- Tables (migration 41, Stage 2; written as 38 and renumbered when `next` took 38 to 40): `workflow_runs`, `workflow_calls`, `workflow_logs`, columns `chats.workflow_run_id` and `chats.workflow_call`. Protocol (Stage 2): `WorkflowRun`, `WorkflowCall`, `Chat.workflowRunId?`, `Chat.workflowCall?`, `MessageSource` kind `workflow`, events `workflow.run.upserted` and `workflow.call.upserted`, id prefix `wfr`.
- Script engine (Stage 1) exports: `parseWorkflow(source)` → `{ meta, body }` or throws `WorkflowSourceError { line, message }`; `resolveSource(input, root)`; `parseAgentOptions(value)` → `AgentOptions`; `assertSchema(schema, path)`, `validateValue(schema, value)` → `string[]` of errors; `callKey(input)` (no previous key); `executeWorkflow({ body, args, limits, signal, capabilities })` where `capabilities` are `agent(prompt, options, signal)`, `workflow(ref, args, context)`, `log(message)`, `phase(title)` and the call numbering is done by the caller of `agent` in invocation order.

## Stage 1 — Script engine

**Depends on:** None.

**This stage:** the pure part of the feature, with no database and no chats, so it can be tested alone. It reads a script without running it (literal `meta`), resolves `script`, `scriptPath` and `name` against a folder, checks agent options and the schema subset, computes the replay key, and runs the body in QuickJS with the globals of spec 3.2, the determinism rules and the limits. It encodes decisions on the format, the sandbox and the key.

- [x] Complete
  - [x] `meta` is parsed as a literal with line-numbered errors; the body keeps its line numbers
  - [x] `scriptPath` and `name` are confined to the folder; size and encoding limits hold
  - [x] The schema subset is checked and values are validated against it
  - [x] `agent`, `pipeline`, `parallel`, `phase`, `log`, `args`, `budget`, `workflow` behave as the spec says, with bounded concurrency in invocation order
  - [x] `Date`, `Math.random`, `eval`, `Function`, `import()`, `require`, `process`, `fetch` are unavailable; a spin loop, a memory bomb and a deep recursion fail the run, not the daemon
  - [x] The two QuickJS packages are added, `THIRD-PARTY-LICENSES.md` regenerated with `./clowdy licenses`, and the daemon bundle still builds and runs the sandbox

**Files**

- `apps/daemon/src/workflows/source.ts` — create: the literal parser and the source resolver; it cannot live in `types.ts`, which holds types only
- `apps/daemon/src/workflows/schema.ts` — create: the schema subset checker and validator
- `apps/daemon/src/workflows/options.ts` — create: `parseAgentOptions` with its aliases
- `apps/daemon/src/workflows/key.ts` — create: canonical JSON and `callKey`
- `apps/daemon/src/workflows/sandbox.ts` — create: `executeWorkflow` over QuickJS, the scheduler and the globals
- `apps/daemon/package.json` — `dependencies`: the two QuickJS packages; `bun.lock`; `THIRD-PARTY-LICENSES.md`
- `apps/daemon/test/workflows-source.test.ts`, `workflows-schema.test.ts`, `workflows-sandbox.test.ts` — create

**Done when:** a script with `pipeline`, `parallel`, nested `workflow()` and a structured call runs against fake capabilities, returns the same value on a second run with the same answers, and every sandbox escape in spec check 8 is refused.
**Verify:** `cd apps/daemon && bun test --timeout 20000 test/workflows-*.test.ts && bun run typecheck && bun run lint`; `bun run bundle` and run the bundled daemon far enough to execute a trivial script.
**Commits:** `eacfca87` merge of the engine (`f6e03a45`, `b6a6276b`, `5f5c2dd0` and the sandbox work), `2a2f6f2e` review fixes, `c02dca14` follow-ups. checked: `bun test` of `workflows-{source,schema,key,sandbox}` (exit 0), daemon typecheck and lint (exit 0), an independent review by a separate thread (`review-script-engine.md`). not checked: Windows, a script that runs hostile code for minutes.

## Stage 2 — Persistence and protocol

**Depends on:** None.

**This stage:** the records and the types the other stages share. Runs, calls and log lines live in SQLite, written in the same transaction as the state change; chats get two write-once columns that mark a worker; the protocol carries the new types, events and read routes; the client is kept compiling and the sidebar does not list workers. It encodes the persistence decision (spec 6.1) and the worker marking (5.1).

- [x] Complete
  - [x] Migration 41 (first written as 38) creates the three tables and the two chat columns; a run and its calls are removed with the origin chat
  - [x] `db/workflowRuns.ts` reads and writes runs, calls and log lines with the row mapping conventions of the other `db/*.ts`
  - [x] Protocol: types, events (`workflow.run.upserted`, `workflow.call.upserted`), `Chat.workflowRunId` and `workflowCall`, `MessageSource` kind `workflow`, id prefix `wfr`, routes `GET /v1/projects/:id/workflow-runs` and `GET /v1/workflow-runs/:id` (run, calls, log)
  - [x] The renderer compiles and shows a `workflow` message source as one plain line; workers are shown in the Agents list like any thread (no special case)
  - [x] Deleting a chat deletes the workers of its runs

**Files**

- `apps/daemon/src/db/migrations.ts` — `MIGRATIONS`: version 41 (first written as 38)
- `apps/daemon/src/db/workflowRuns.ts` — create: rows and CRUD; it cannot live in `db/runs.ts`, which is the agent-run table
- `apps/daemon/src/db/chats.ts` — `ChatRow`, `toChat`, `upsertChat`: the write-once columns, left out of `ON CONFLICT UPDATE` as `parent_chat_id` is
- `apps/daemon/src/ids.ts` — `IdPrefix`: `wfr`
- `apps/daemon/src/domain/chats.ts` — `NewChat`, `createChat`, the delete path: workflow workers go with their origin
- `packages/protocol/src/domain.ts`, `events.ts`, `api.ts`, `index.ts` — the types, events and routes
- `apps/daemon/src/http/routes.ts` — the two read routes
- `apps/desktop/src/renderer/features/agents/agentTree.ts`, `stream/StreamRow.tsx` and the fixtures that list message sources — minimal handling
- `apps/daemon/test/workflow-store.test.ts` — create

**Done when:** a run with calls written through `db/workflowRuns.ts` survives reopening the database, comes back through both routes, a deleted origin chat takes its runs and workers with it, and the desktop typechecks and its tests pass.
**Verify:** `cd apps/daemon && bun test --timeout 20000 test/workflow-store.test.ts test/storage.test.ts && bun run typecheck && cd ../.. && bun run typecheck && bun run test`
**Commits:** `71b9b6b6` merge of persistence and protocol. checked: `workflow-store` and `storage` tests, protocol typecheck, a chat deleted with its runs. not checked: a database of the user with many runs.

## Stage 3 — Workflow service

**Depends on:** Stage 1, Stage 2.

**This stage:** the heart of the feature. `WorkflowService` starts a run from a source, evaluates the script in the sandbox, turns each `agent()` call into a recorded call that the host carries out, replays recorded successes, retries transient failures, bounds concurrency, cancels, recovers after a restart, resumes a finished run and reports the end to the origin. It knows nothing about chats: everything outside goes through `WorkflowHost`. Tests drive it with a scripted host.

- [x] Complete
  - [x] Start, state transitions, `maxActiveRuns`, `maxConcurrentAgents`, `maxAgentCalls`, `runTimeoutMs`, `callTimeoutMs`
  - [x] Calls are keyed, matched to stored rows by identity or given the next index, written before dispatch and settled in one transaction with their state
  - [x] Replay by identity (key and occurrence) after a restart, stored index kept; replay-while-nothing-ran-live on resume
  - [x] Transient retry twice with 5 s and 20 s backoff, count stored; `onRestart: 'fail'`; the restart note
  - [x] Cancel: records first, aborts workers, rejects pending calls, wins races with completions
  - [x] Recovery on start up to `maxRecoveries`, then `interrupted`; the origin is told once, `retry` and `abandoned` handled
  - [x] Config fields and their environment variables

**Files**

- `apps/daemon/src/workflows/service.ts` — create: `WorkflowService`; it cannot join `host.ts`, which is only the interface
- `apps/daemon/src/config.ts` — `Config` and its loader: the six limits
- `apps/daemon/test/helpers.ts` — `testConfig`: the new fields; `apps/daemon/test/config.test.ts`
- `apps/daemon/test/workflow-service.test.ts` — create: a scripted `WorkflowHost`, a real database, restart by reopening it

**Done when:** against a scripted host, the checks of spec section 10 numbered 1, 2, 4, 5, 6 and 7 pass, including a restart in the middle of a fan-out that replays the finished calls and runs only the rest.
**Verify:** `cd apps/daemon && bun test --timeout 20000 test/workflow-service.test.ts test/config.test.ts && bun run typecheck && bun run lint`
**Commits:** `b4151cce` merge of the service, `6f20b856` review fixes, `464a7f49` a start overtaken by a shutdown. checked: `workflow-service.test.ts` (66 tests, among them a crash after every persisted change), typecheck and lint (exit 0), an independent review. not checked: runs of days.

## Stage 4 — Workers on chats

**Depends on:** Stage 2.

**This stage:** the `WorkflowHost` over real chats and runs. A call becomes a worker thread of the origin chat in autopilot with the origin's agent, model and effort or the call's own, in the origin's folder or a worktree of its own; it is told it is a worker; its final answer or its submitted value is the result; it never wakes the origin; the end of a run is delivered to the origin as a message. It implements spec section 5 and the notice of 4.3.

- [x] Complete
  - [x] `select` resolves role, engine, model and effort as `ThreadService.spawn` does and refuses an unknown agent
  - [x] `execute` makes the worker chat (a thread of the origin, marked, autopilot), sends the framed prompt, awaits its run through `Store.subscribe`, and stops it when the signal aborts
  - [x] Text result from the run's result or `lastTurnText`; a worker with background work open is not finished; empty text fails
  - [x] `workflow_result` is a tool only on chats of structured calls; invalid values are answered with the validation error, the third fails; a turn that ends without a value is told once
  - [x] Failure classification: the run's failure code decides `transient`
  - [x] The worker's system prompt is the worker frame, not `thread`; autopilot nudges, thread notices and branch naming ignore workers
  - [x] `notify` sends the origin one message with source `workflow` through `sendMessage`; an archived or deleted origin is `abandoned`

**Files**

- `apps/daemon/src/workflows/workers.ts` — create: the host; `ThreadService` stays the thread tool's and is not stretched to workers
- `apps/daemon/src/runs/threads.ts` — `ThreadService`: expose engine and role resolution (`resolveSelection`) for the host to reuse
- `apps/daemon/src/runs/prompts.ts` — `skillPrompt`, `promptChat`: the worker frame
- `apps/daemon/src/runs/notices.ts`, `autopilot.ts`, `service.ts` (`modeOf`), `domain/workspaces.ts` (`canNameBranch`) — workers are not threads
- `apps/daemon/src/runs/tools.ts`, `runs/worker-tools.ts` — create `workflow_result`; it follows `worktree-tools.ts`, which also depends on the chat's row
- `apps/daemon/test/workflow-workers.test.ts` — create, with `ScriptEngine` as the agent

**Done when:** with the scripted engine, `execute` returns the text of a worker, a validated structured value after one repair, a `failed` outcome with `transient` set from the failure code, and `cancelled` after an abort that also leaves the worker's run cancelled; the origin chat gets no thread notice from any worker.
**Verify:** `cd apps/daemon && bun test --timeout 20000 test/workflow-workers.test.ts test/threads.test.ts test/autopilot.test.ts test/tools.test.ts && bun run typecheck && bun run lint`
**Commits:** `092f08eb` merge of the workers, `f05444ce` review fixes. checked: `workflow-workers.test.ts`, typecheck, lint, an independent review. not checked: Codex and Cursor workers.

## Stage 5 — Tools, command and wiring

**Depends on:** Stage 3, Stage 4.

**This stage:** connects the service to the daemon and to agents. `WorkflowService` is created in `daemon.ts` with the workers host, recovers after `runs.recover()`, and stops with the daemon. The orchestrator gets `workflow_validate`, `workflow_run`, `workflow_status`, `workflow_history`, `workflow_list` and `workflow_stop`, which are also the `clowdy workflow …` commands; a first `workflows` skill folder teaches those commands so the vocabulary checks stay true.

- [x] Complete
  - [x] `daemon.ts` wiring order: after `ThreadService`, recovery between `runs.recover()` and `driver.resumeWaiting()`, stop before the driver
  - [x] The six tools with the bounded outputs of spec 9; large fields cut with a note
  - [x] `ToolDeps.workflows`, `toolsFor`, `EXAMPLES` for the CLI, the pinned tool lists in tests
  - [x] `skills/workflows/SKILL.md` (commands and a minimal example), `scripts/validate.ts` and `test/skills-vocabulary.test.ts` know the `workflow` group
  - [x] The routes of Stage 2 serve live data

**Files**

- `apps/daemon/src/daemon.ts` — `startDaemon`: construct, recover, stop
- `apps/daemon/src/commands/context.ts` — `Services`
- `apps/daemon/src/runs/workflow-tools.ts` — create: next to `thread-tools.ts`, which it follows
- `apps/daemon/src/runs/tools.ts`, `tool-kit.ts` — `toolsFor`, `ToolDeps`
- `apps/daemon/src/cli/clowdy.ts` — `EXAMPLES`
- `apps/daemon/test/tools.test.ts`, `cli.test.ts`, `skills-vocabulary.test.ts`, `helpers.ts` — updated
- `packages/system-skills/skills/workflows/SKILL.md` — create; `packages/system-skills/scripts/validate.ts`, `README.md`
- `apps/daemon/test/workflows-e2e.test.ts` — create: the checks of spec section 10 numbered 1 to 10 through the real tools and `ScriptEngine`

**Done when:** an orchestrator driven by `ScriptEngine` validates, runs, inspects and stops a two-stage workflow through the tools, and the same through `clowdy workflow run --script-file -`; a harness restart in the middle continues the run.
**Verify:** `cd apps/daemon && bun test --timeout 20000 test/workflows-e2e.test.ts test/tools.test.ts test/cli.test.ts test/skills-vocabulary.test.ts && bun run typecheck && bun run lint && cd ../../packages/system-skills && bun run test`
**Commits:** `9ef40d9e` merge of the tools and the wiring (`0f38c3a7`, `b6a85ebb`, `a8e2aa9e`, `d98fbf66`, `c964f6fd`, `d603f28b`, `383ffb1a`). checked: `workflows-e2e`, `tools`, `cli`, `skills-vocabulary`, `bundle` tests (exit 0), the whole daemon suite by the thread (3609 pass, 0 fail). not checked: Windows, the Linux server package.

## Stage 6 — Skills

**Depends on:** Stage 5.

**This stage:** teaches agents. The `workflows` skill gets the authoring reference (format, options, schemas, determinism, patterns, how to write a script that survives a restart and a script that is idempotent where it must be) and the run reference (validate, start, inspect, stop, resume, limits). The `orchestrate` skill gets a short section and a reference that tell the orchestrator when a workflow is the right tool, from [research/when.md](research/when.md).

- [x] Complete
  - [x] `workflows/SKILL.md` first 5,000 tokens hold the rules; `references/authoring.md`, `references/patterns.md`, `references/runs.md`
  - [x] `orchestrate/SKILL.md`: one routing row and the loop's Work step name the choice; `orchestrate/references/workflows.md` holds the decision rules, cost warning and shapes; the cross-skill spans are marked
  - [x] `orchestrate/references/threads.md` and `plan-and-sizing.md` point to it where threads are compared with other options
  - [x] The validator, vocabulary test and README pass

**Files**

- `packages/system-skills/skills/workflows/SKILL.md`, `references/authoring.md`, `references/patterns.md`, `references/runs.md` — create
- `packages/system-skills/skills/orchestrate/SKILL.md`, `references/workflows.md` (create), `references/threads.md`, `references/plan-and-sizing.md`
- `packages/system-skills/README.md`, `scripts/validate.ts`

**Done when:** an agent given only the `workflows` skill writes a script that `workflow_validate` accepts, and the orchestrate skill's decision rules choose a workflow for the six shapes in `research/when.md` and not for the five it lists as wrong.
**Verify:** `cd packages/system-skills && bun run test && bun run lint && bun run typecheck && cd ../../apps/daemon && bun test --timeout 20000 test/skills-vocabulary.test.ts`; a fresh agent writes a script from the skill alone and `clowdy workflow validate` accepts it.
**Commits:** `3bd15c56` merge of the skills (`2c17551d`, `722af5f3`, `9ecd3846`). checked: `packages/system-skills` test, lint and typecheck, `skills-vocabulary`, `skills-api`, `workflows-skill` (exit 0); two fresh writers and eleven decision requests answered as intended. not checked: the fresh-writer check after the resume fix, a real orchestrator choosing a workflow unprompted.

## Stage 7 — Verification and records

**Depends on:** Stage 6.

**This stage:** the integrated result is checked as a user would see it, then recorded. A throwaway daemon with its own data folder runs a real workflow with real agents, is killed in the middle and restarted; the rest of spec section 10 is confirmed against the running code, not the tests. The decision and the check are recorded in the project documents and in the daemon's guide.

- [ ] Complete
  - [ ] Real run: a two-call pipeline from a chat with a real agent; the origin gets the completion
  - [ ] Real restart: kill the daemon with one call finished and one running; after restart the first is replayed, the second runs again, the result arrives
  - [ ] Real stop: stop a run with a running worker; no process is left
  - [ ] Full gates: `bunx turbo run build lint typecheck test --affected`, the daemon's `bun test`
  - [ ] `.clowdy/docs` decision and check records; `apps/daemon/AGENTS.md` section; `.briefback/clo-283-workflows` kept as the plan's archive

**Files**

- `.clowdy/docs/decisions/2026-11-30-workflows-use-the-claude-and-bb-format.md`, `.clowdy/docs/checks/2026-11-30-durable-workflows.md`, `.clowdy/docs/index.md` — create and update
- `apps/daemon/AGENTS.md` — `Workflows` section

**Done when:** the three real checks pass on a throwaway daemon, the gates are green, and the records exist.
**Verify:** the commands in the check record; `bunx turbo run build lint typecheck test --affected`
**Commits:** None yet.
