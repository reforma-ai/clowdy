# Durable and safe local dispatch

Snapshot: 2026-11-28. The mechanisms below are recommendations and questions, not implemented behavior.

## Boundaries and failure cases

The most reliable transition boundary is where `updateTask` has both old and new task in the same transaction. Consider writing a durable transition record there, including old/new relevant values, stable event identity, project, and explicit origin (person, run or system). An alternative is a transactionally maintained prior-state projection consumed from the existing event log; it needs an initial snapshot and cursor captured atomically, retention guarantees and reconciliation. Whole-task upserts alone cannot say whether a change is user-authorized, nor whether an event first seen after startup was a transition. Labels and assignees require new model, storage, validation and mutation paths before such events can exist.

A persistent, opt-in rule version and dispatch ledger can record matching, suppression, errors, cancellation and the linked task/chat/run. Use a database uniqueness constraint for the chosen occurrence identity, and atomically record the claim and create/link the run in the same store transaction. Launch only after commit, as `RunDriver.launch` already does; on startup scan unprocessed occurrences and resume eligible queued runs. Confirm atomicity across the actual APIs before implementation: the existing synchronous `task.start` handler is command-owned and may need a shared domain operation. Avoid an unprotected window between a claim and run creation, and avoid relying on an in-memory listener or a fresh command request ID as the deduplication key.

The event identity is not the same as a task identity: a user may intentionally remove and later re-add a label or move a task back and forward. Decide whether each transition, each rule version, or a manually rearmed task permits another run. Multiple rules matching one change need an explicit per-task conflict policy. A uniqueness key plus the existing active-run check handles different aspects; neither alone defines intended re-trigger behavior. The ledger must retain canceled or failed occurrences so a restart or run-driven move to TODO does not silently restart them. Explicitly attribute run/system changes or otherwise suppress self-generated loops, including changes by child runs; `createdBy` is insufficient.

SQLite provides atomic transactions within a single database, and serializes writes; it cannot atomically commit external model calls or side effects. A durable run creation is not a promise that arbitrary actions happen exactly once. See [SQLite atomic commit](https://www.sqlite.org/atomiccommit.html) and [SQLite isolation](https://www.sqlite.org/isolation.html), accessed 2026-11-28. In particular, avoid automatically replaying an interrupted active run without a policy for uncertain external effects.

## Ranked next steps

1. Define the rule contract before implementation: explicit disabled-by-default per-space enablement, exact statuses/label/assignee, allowed origin, agent and permissions, and an activation boundary. Recommended default: future matching changes only; offer existing matches as a separate explicit preview and action. Persist enablement and its cursor/snapshot atomically so enabling cannot lose or accidentally replay an event.
2. Model missing backlog, labels and assignment across daemon, protocol and user entry points. Choose stable per-space IDs and define create-with-label, assignment replacement/removal, deletion, archive, restore and status changes; require a real backlog-to-selected-TODO transition for that rule.
3. Add a durable transition/dispatch ledger and shared transactional task-start operation. Recheck rule enabled/version, task eligibility, active ownership, archive/deletion and assignment at claim and immediately before execution; make the behavior for an already queued run explicit. Record visible reasons for skip, wait, failure and cancellation.
4. Reuse task-linked orchestrator, dependency blocking, run cancellation and scheduler limits. Add per-rule or per-space pending/active limits, bounded retries, cooldown or rate controls, queue overflow handling and spend/time limits as explicitly chosen; the existing scheduler caps active running work, not accumulation or cost. Make pause/disable, queued cancellation and running cancellation visible and distinguish their effects.
5. Verify in a real task-to-agent flow and with deterministic daemon harness tests, including restart at each transaction/launch boundary. Document permissions and workspace selection before unattended execution.

## Decisions still open

- Is assignment a person, an agent, or a factory identity? Can a factory claim a human-assigned task, and is changing assignment an authorization to execute?
- Are existing matches ignored, previewed for manual pickup, or bulk launched? Are new tasks created directly with matching labels/assignment eligible?
- Are repeated qualifying transitions allowed after completion, failure or cancellation? Which rule wins if several match? Can agents intentionally trigger other tasks?
- Does disabling a rule drain, cancel or retain queued work, and does it stop active runs? What happens when dependencies, labels, assignment or status change while waiting?
- Which agent, mode, permissions, workspace/worktree and review requirements apply? What concurrency, backlog size, retry, time and spend limits are appropriate? What happens when an agent is unavailable?
- How long are events and dispatch decisions retained, and what does the user see when processing falls behind or a rule cannot run?

## Checks for implementation

Test matching and nonmatching transitions, no-op edits and creation; two labels/rules firing together; repeated delivery, remove/re-add and concurrent starts; activation against pre-existing matches; crashes before and after ledger/run commit and after launch; active versus queued restart; cancellation/disable while queued or running; changed assignment or deleted/archived task while waiting; dependency blocking and release; failed/interrupted runs and their automatic status changes; run-origin loops including child runs; engine unavailable, queue limit and scheduler saturation. Assert one linked chat/run per allowed occurrence and a visible reason for every suppressed or failed decision. Exercise the end-to-end task-to-agent flow using a controlled agent before any unattended real-agent trial.

Limits: no code was modified, no tests or live dispatch ran, and no factory-specific feature was proven absent outside the inspected paths. External documentation covers SQLite transaction guarantees, not agent side-effect idempotence.
