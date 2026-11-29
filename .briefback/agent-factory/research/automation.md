# Scheduled work, workflows and factory dispatch

## What exists

`apps/daemon/src/runs/scheduler.ts` queues already-created runs under global, provider and project concurrency limits. It is not a cron or persistent trigger scheduler. `apps/daemon/src/runs/threads.ts` handles child-thread launch; tasks and run links live in `apps/daemon/src/domain/tasks.ts`, `apps/daemon/src/db/runs.ts` and the task tools. The orchestrator's instructions in `packages/system-skills/skills/orchestrate/` support agent-directed delegation; instructions alone do not establish deterministic workflow replay. `packages/protocol/src/domain.ts` has a backlog status category, but no task label or assignee property in the inspected `Task` interface. Whether an individual space has a backlog status is configuration.

## BB references

[Automations](https://getbb.app/guides/run-an-agent-on-a-schedule) schedules agent or script work; [Workflows](https://getbb.app/marketplace/workflows) runs fan-out and pipeline scripts, records run state, caches successful agent calls and can resume after restart. Its workflow script is restricted, while worker agents retain their usual permissions. These are distinct capabilities. References accessed 2026-11-28.

## Candidate boundaries

1. **Schedules:** create, enable, pause and test a one-shot or repeating job with project, prompt/script, provider, timezone, history, errors, next run and manual stop. Decide missed-run and daylight-saving behavior, overlap policy, safe credentials and retry limits. Reuse existing run concurrency limits, rather than confusing them with time scheduling.
2. **Durable workflow:** track steps, structured outputs and child runs, status, deadlines and stop; support sequential and parallel work and resume after restart. A cached step cannot make arbitrary external writes exactly once: distinguish replaying recorded results from executing a side effect. Decide authoring model, versioning, retries, budgets, sandbox and how questions and manual approvals suspend a run.
3. **Factory pickup:** configure explicit, opt-in rules on a project's source and events: Linear delegate to Clowdy, a selected status transition such as backlog → a designated TODO, and/or a tag. Match only rules the user enabled, check dependencies and eligibility, link a task to a run/worktree and record decisions, rejection and outcome. Support pause, concurrency and duplicate suppression; reconcile pending events after restart or missed delivery. Avoid automatic re-trigger when the agent updates the same status or label. A status named TODO is not inherently an authorization to run all tasks.

A Linear delegate trigger depends on its integration; local transitions can be designed independently. The factory can launch a normal run before durable workflow support exists, then opt into workflows later. An always-on remote daemon improves unattended availability but is not required for local operation. Check concurrent duplicate events, out-of-order updates, first enable on an existing backlog, reconnect/restart, cancelled or archived tasks, changed assignment while queued, trigger loops, rate limit and a failing worker.
