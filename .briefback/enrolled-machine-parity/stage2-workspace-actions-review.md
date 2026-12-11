# Stage 2 workspace actions: independent review

2026-12-11. HEAD `2892ab5a5` plus the uncommitted stage 2 slice. Concurrent uncommitted changes in desktop, the plan, `backend-real-adapter.test.ts` and stage 3 evidence were present and not touched. CLO-759 remains incomplete.

## Reviewed

`packages/protocol/src/backendWorkspace.ts` (finite command table, strict per-variant check, excluded fields), `apps/daemon/src/backend/workspace/commands.ts` (scope policy), the `/v1/commands` route, the worker marker header in `daemon.ts`, the actions test and the evidence file; against the plan Decisions, `apps/daemon/AGENTS.md` command idempotency rules and the `CommandResult` contract.

## Findings

- Fixed: the scope refusal returned `{ error: { code: 'forbidden' } }` with 403. That is not a native `CommandResult` (no `ok`, `requestId` or message, and `forbidden` is not an `ErrorCode`), so a native consumer could not tie it to its request. It now uses `failure('unauthorized', …, requestId, 403)`. The actions test asserts the envelope and request ID.
- Confirmed sound: the marker is set after the transport's headers, so a remote caller cannot omit or forge it for `workspace-command`; the check runs after schema validation and before execution or idempotent replay, so a refused command is never stored; a parse failure fails closed; ID resolution covers project, parent, task, chat and run (including `chat.create.taskId` and `task.create.chatId`), and a routed chat or its run is refused; timeouts never retry and explicit retries share the native `requestId`.
- Accepted by design (plan Decisions): a fully trusted member acts as the machine's OS account, so `project.add` folder paths, `chat.setMode` autopilot and `chat.send` are within that grant. Privileged approvals, credentials, installers, attachments, browser fields and `removeWorkspace` stay refused.

## Residual gaps (not fixed, outside this slice)

- A routed chat's local descendants (threads) are not checked when the parent chat is local; unlikely, needs a worker-store descendant query.
- `workspace.*` commands check the project only, not that `workspaceId` belongs to it; native validation handles that.
- Scripted successful turn, queue, edit and fork acceptance is not added: the shared `backend-workspace-fixture.ts` starts a daemon with no scripted engine and is outside my ownership. It needs an optional harness options argument (`scriptEngines`, see `edit.test.ts`).
- Agent/model inventory round trips remain policy-tested only.

## Checks

- Daemon focused gate (`bun test --timeout 30000`: actions, operations, sessions, terminals, backend-auth, commands, machine-workspace, upgrade): 95 pass, 0 fail, 837 assertions.
- Protocol `src/backendWorkspace.test.ts`: 151 passed; protocol typecheck exit 0.
- Biome on `routes.ts`, `commands.ts`, the actions test and `backendWorkspace.ts`: clean.
- Daemon typecheck: 18 existing errors, none in changed paths.
- Not run: full suite, live host, app restart, commit or PR.

## Files changed by this review

`apps/daemon/src/http/routes.ts` (refusal envelope), `apps/daemon/test/backend-workspace-actions.test.ts`, this file. Before any later commit or PR, read `clowdy git pr-attribution` and follow it.

## Final pass (same day, supersedes the gaps above)

Settled decision applied: explicit full machine trust under the OS account; ordinary `project.add`, sends and modes behave as in the native UI; backend identity is never borrowed and scoped collaboration authority is not widened.

Changes:
- `apps/daemon/src/backend/workspace/commands.ts`: any command naming a chat (or the chat of a run) is refused with the native-shaped 403 when a thread below that chat is a backend-routed chat (`routedBelow`, recursive query on `parent_chat_id`).
- `apps/daemon/test/backend-workspace-fixture.ts`: `fixture(daemon: DaemonOptions = {})` passes options to the harness; existing callers unchanged.
- `apps/daemon/test/backend-workspace-actions.test.ts`: three new tests. (1) A scripted engine turn through a machine session: send, queue two messages, remove one, `run.stopAgents`, release the gate, the queued message runs, then `chat.fork` at the answer and `chat.edit` of the first message both succeed and the edited turn starts. (2) Routed-descendant scope regression: archiving a local parent of a routed thread is refused with `ok:false` and the request ID. (3) A `workspaceId` of another project keeps native `not_found` (native already checks the project; no extra policy added).

Checks: daemon focused gate (actions, operations, sessions, terminals, backend-auth, commands, machine-workspace, upgrade, backend-chats) 106 pass, 0 fail; protocol workspace tests 151 pass; daemon typecheck 18 existing errors, none in these paths; Biome clean on changed files.

Remaining gaps: `chat.moveQueued`, `chat.sendQueued`, question answers and `run.cancelQuestion` are policy-admitted but have no scripted acceptance; agent/model inventory round trips are policy-tested only; no live provider, host, app, full suite, commit or PR. The routed check covers descendants only, not routed ancestors of a local chat (a routed chat is refused itself).

## Parent integration

Tightened the same scope check to operate on a run's chat as well as a directly named chat, and to include a routed ancestor of a local thread. The latter gets an ordinary scoped refusal regression. This preserves backend actor authority rather than conflating it with machine trust. On HEAD 0401b3160 with the reviewed workspace-action diff and concurrent desktop work, the focused actions file passed: exit 0, 7 tests, 63 assertions. Scoped Biome passed; daemon typecheck retains the same 18 baseline errors, none in the action paths. Other scoped tests remain as observed above; final integrated acceptance still needs the full product flow and remaining unsupported surfaces.
