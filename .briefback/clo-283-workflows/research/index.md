# Durable multi-agent workflows

Snapshot: 2026-11-28, Clowdy commit `cf5c9466837683199efe4debc862dfe2e98d6f4d`. Scope: repeatable sequential and parallel agent work, restart, failures, cancellation, replay, permissions and external effects. This is research for CLO-283, not an implementation or a settled plan.

Clowdy already persists chats and runs, schedules agent capacity and supports agent-directed child threads. Active turns interrupted by a daemon restart are not automatically replayed as workflow steps. BB documents a separate restricted JavaScript workflow runner with cached successful agent calls, but worker permissions remain their normal permissions. Persisting a result does not resolve an external write whose acknowledgement was lost.

- [Clowdy execution and BB comparison](execution.md) maps the current flow, recovery, cancellation and evidence.
- [Options and execution contract](options.md) compares viable approaches, replay and safety semantics, proposed checks and open decisions.

The highest-value next step is to agree on the meaning of restart, retry, cancellation and uncertain external effects before choosing a language or promising automatic resumption. Then prototype a small local durable step coordinator on existing run primitives and compare its crash behavior with a self-hosted engine. This is a recommendation, not an implementation decision.

Open product decisions include worker permissions and approvals, handling uncertain effects, failure and cancellation policy, result reuse when inputs or definitions change, data retention, and whether workflows must run offline on one machine. See the topic pages for concrete alternatives.

Limits: source and public documentation inspection only. No live BB, Clowdy workflow, crash experiment, benchmark, dependency proof of concept or test suite was run. BB's linked source could not be fetched through the web tool; its claims are product documentation, not independent verification. Existing notes and selected implementation paths were checked; this is not an exhaustive repository or security audit. Workflows cannot run while their host is off merely because progress is durable.
