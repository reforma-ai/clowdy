# Independent root task start

Task: CLO-740. Research only; no live agents started.

## Findings

- `apps/daemon/src/commands/task.ts` `task.start` validates with `requireStartableTask`, checks enabled engine, creates an unparented chat, assigns the task to an orchestrator run, links it, writes `taskMessage`, and launches. Its protocol in `packages/protocol/src/commands.ts` accepts only task ID, engine and force; it returns chat and run IDs. `domain/tasks.ts` also rejects archived, cross-space and already active tasks; `resolveTask` accepts keys within the caller's space.
- `commands/chat.ts` `taskOf`, `makeChat`, and async `chat.create` reuse that validation and create workspace records after repository inspection. `domain/workspaces.ts` `prepareWorkspace` actually creates and sets up the tree on the first run; `runs/driver.ts` fails the run on failure and leaves it retryable. Thus an immediately returned path is a planned path, not proof that creation succeeded; existing behavior does not meet a strict no-orphan-on-creation-failure guarantee.
- `runs/threads.ts` `spawn` and `resolveSelection`, and `runs/thread-tools.ts`, illustrate session-scoped caller validation, provider/model selection, explicit base and workspace metadata. They create child chats and thread-specific prompts, so should not be used to simulate a root. `git/worktreeBase.ts` and `domain/workspaces.ts` own base resolution and git creation. Inspect their failure and cleanup contracts before reusing them.
- `runs/tools.ts` `toolsFor` filters tools denied by the delegation snapshot; `engine/acp/bridge.ts` provides the session credential and exposes only registered tools. `cli/args.ts` derives CLI flags and help from tool schemas. Register a new named tool through this surface and enforce live caller, space and permission checks server-side; never expose a general privileged command endpoint. Backend-linked tasks use `backendTaskTools`, so their start/claim path needs explicit investigation before promising support.
- `commands/index.ts` persists results per request ID and coalesces in-flight asynchronous duplicates. Tool calls need an explicit stable idempotency key or equivalent; separate request IDs still need an atomic active-task claim and a second validation after asynchronous repository reads. Avoid a force default.
- `runs/prompts.ts` `taskMessage`, `firstMessage`, and attribution instruction supply existing task and current attribution guidance. A root does not inherit caller conversation: require explicit user scope/instructions in its first message, including attribution overrides, without treating task metadata as permission to broaden scope. Preserve ordinary root prompt behavior and do not copy thread parent instructions.

## Recommended integration

Extract a shared root-start operation from `task.start` and the `chat.create` workspace preparation/validation path; accept caller-selected folder, optional fresh workspace/base, engine/model and explicit assignment. Resolve the task in the caller's space, default selection to the caller's actual run selection, validate explicit overrides strictly, create an unparented task-linked chat and assigned run, and return IDs plus workspace path and an honest preparation state. Keep validation and claiming transactional across concurrent requests. Ensure failures compensate only resources created by this request, with ownership checks and no deletion of preexisting branches or trees. Current asynchronous preparation requires an explicit design for when success is returned and cleanup is safe; do not claim the existing path already provides this guarantee.

## Decisions and verification

- Decide whether the API waits for physical tree/setup readiness before success, or returns a pending run and reports failure/cleanup later. Define cleanup if setup has written user files, the daemon stops, or cleanup itself fails.
- Decide the idempotency key contract and retention, whether force is ever permitted, and support for backend-linked spaces. Define unavailable model behavior when provider capabilities are unknown until session startup; fail closed rather than silently substituting an explicit selection.
- Use isolated daemon harnesses with `GateEngine`/`ScriptEngine`, never a live agent. Extend `test/runs.test.ts`, `test/commands.test.ts`, `test/chat-model.test.ts`, `test/worktree-flow.test.ts`, `test/threads.test.ts`, and CLI/tool tests as appropriate. Cover simultaneous same/different keys, active and archived tasks, cross-space and denied tools, root parent absence, task assignment, inherited and overridden model, missing base/model, git/setup failure and cleanup, restart/retry, and explicit scope/attribution in the first prompt. Verify no orphan rows, branches or paths and that caller-owned resources survive.

## Limits

Static source inspection only; no tests or live starts were run. Model availability timing, backend task claims, exact cleanup primitives and permission policy for the new tool require deeper implementation-time inspection. Existing unrelated `bun.lock` modification was left untouched.

## Settled implementation decision

The user chose the existing ThreadService spawn and asynchronous worktree
lifecycle, with parentage omitted for root task starts. No synchronous readiness,
compensating deletion, or new idempotency infrastructure is required. Earlier
recommendations above about extraction and cleanup are superseded. Startability
and live delegation checks run atomically after repository inspection. Backend
task starts fail explicitly. Separate review and integration belong to the parent.
