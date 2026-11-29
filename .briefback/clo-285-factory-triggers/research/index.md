# Local task triggers for a software factory

Snapshot: 2026-11-28, checkout `cf5c9466837683199efe4debc862dfe2e98d6f4d`. Scope: opt-in dispatch when local tasks gain labels, are assigned, or move from backlog to a selected TODO status, including safe activation, durability, run ownership and limits. This is research for CLO-285, not an implementation or acceptance claim.

The daemon already persists task snapshots and can start a task-linked orchestrator with dependency waiting and concurrency limits. It does not currently model task labels or assignees; default spaces have no backlog status. The persisted change feed contains the new task, not the old value or change actor, so a restart-safe transition trigger needs explicit transition data or a durable prior-state projection. Existing task-start duplicate checks guard active runs, not repeated events after a run ends. Run-driven status changes make loop prevention essential.

- [Task model and dispatch lifecycle](task-lifecycle.md) — actual input, persistence, events, chat, run, recovery and limits
- [Trigger durability and safety](trigger-safety.md) — design implications, ranked next steps, product decisions and verification cases
- Prior research: [factory automation](../../agent-factory/research/automation.md)

Key sources: `packages/protocol/src/domain.ts`, `packages/protocol/src/commands.ts`, `packages/protocol/src/events.ts`, `apps/daemon/src/domain/tasks.ts`, `apps/daemon/src/store.ts`, `apps/daemon/src/commands/task.ts`, `apps/daemon/src/runs/service.ts`, `apps/daemon/src/runs/driver.ts`, `apps/daemon/src/runs/scheduler.ts`, and `apps/daemon/src/runs/threads.ts`.

Open product decisions include the assignee identity and meaning, existing tasks at enable time, re-arming and multiple matching rules, cancellation and pause semantics, agent permissions, workspace isolation, and budget/queue limits. The second page gives concrete alternatives and checks.

Coverage: inspected source, selected existing tests and SQLite primary documentation; no application flow, tests, build or real agent was run. Status-management UI, every mutation path, event retention policy beyond searched daemon source, deletion/restore interactions in full, and actual workload and cost limits were not exhaustively verified. Recommendations are inferences, not existing behavior.
