# A shared Clowdy backend and execution machines

Question: can a desktop client join a company's shared backend while agents, models and files remain on independent Windows, Linux and macOS machines? What belongs where, and what must change in Clowdy?

Source baseline: `61751f2ec469c7045a41e0dce659bc5f145fd9b8`, clean worktree before research, 2026-12-07. This is source-level research and a proposed architecture for discussion, not an approved implementation plan.

**Plan and tracking:** [Implementation plan](../plan.md), `CLO-177`. Later decisions in the plan supersede recommendations and open questions in these research notes.

## Findings

- The daemon is already a cross-platform, standalone Bun service, not a Linux-only agent. Linux is the separately shipped headless package. The desktop on macOS and Windows launches its own copy. The daemon also already has an optional fixed direct listener; the separately packaged headless install, supervision and discovery on Mac/Windows are missing as a supported product flow.
- Today, switching environments switches the **entire Clowdy universe**: project list, task board, chats, stream history, settings, agents, Git and files. One desktop has one active daemon at a time, remote or local. Each daemon owns an independent SQLite database and execution state. Multiple desktops connecting to the same daemon share that daemon's state, not distinct identities.
- The desired shape is feasible. Keep local execution close to the tools, accounts and files, but give the shared backend authority over logical spaces, tasks and collaboration. Split physical placement from project identity and let a chat be pinned to a machine/account. In the long run, centralize shareable chat metadata and transcript projections, not ACP session state or raw provider credentials. A central task-only MVP is possible, provided global assignment, task links, agent tools and offline behavior are designed explicitly.
- Do not turn the backend into a remote shell orchestrator. Keep the worker's local scheduler, ACP lifecycle, filesystem and recovery. Use a worker-to-backend authenticated connection with durable command and event acknowledgments. Local desktop mode can run both roles in one installation (initially even one process) with the same contracts.
- This is a substantial domain boundary change, not a network or database setting. A wholesale rewrite is unnecessary and likely riskier than carving out task/project collaboration and progressively moving durable shareable projections.

## Research pages

- [Current topology and supported hosts](topology.md)
- [Data ownership and coupling](ownership.md)
- [Target boundaries and collaboration](architecture.md)
- [Reliability, isolation and adoption](reliability.md)
- [bb: a central server and distributed host daemons](competitor.md) — documented multi-machine and thin-client model, host selection, project mappings, enrollment and central history; direct reference for the desired UX.

## Decisions still open for discussion

1. Does a team member see other members' chat titles, status and readable transcripts, or just linked task results? Is private history the default?
2. Should work continue while the backend is down? Recommended: accepted/running local work continues, global writes wait; no new globally coordinated claims until connectivity returns.
3. Is a worker normally private to its user, or may a company member delegate to another employee's machine? Recommended: private default, explicit share/allowlist.
4. How to identify logical projects with multiple repositories, local-only documents, and different checkout paths? Recommended: explicit project and folder identifiers, not automatic grouping by Git origin.
5. Is the first shared backend tasks plus activity only, or full replicated history? Recommendation: tasks and thin chat/run links first, extensible to explicit transcript sharing.
6. Should the initial package be an optional service role of the current Bun installation? Recommendation: yes; defer a language/hosting switch until measured constraints require it.

## Primary code pointers

`apps/daemon/src/daemon.ts` (composition root); `store.ts` (transactions/events); `db/migrations.ts` (schema); `commands/task.ts`, `runs/task-tools.ts` (human/agent task operations); `runs/driver.ts`, `runs/service.ts`, `runs/queue.ts` (execution); `apps/desktop/src/main/remote/service.ts`, `apps/desktop/src/renderer/root.ts` (single environment); `packages/protocol/src/domain.ts`, `api.ts` (shared contract).

Coverage: inspected current entry points, storage, routes, auth guards, task logic, desktop remote management and prior multi-machine research. No application, remote host, provider, migration or load test was run. Exact Windows/macOS headless supervisor behavior and advanced provider portability need verification. The bb comparison uses pinned public sources and does not establish an equivalent team/multi-tenant backend.
