# Agent factory research

Snapshot: 2026-11-28. Clowdy commit observed: `d6602159ce2d51e341101b369f50be94d309ebba`. The question is how to give Clowdy browser verification, scheduled and durable work, event-driven task pickup, external task synchronization, and a persistent daemon on remote Linux.

Clowdy already has task/run links, task dependencies, child threads, concurrent-run scheduling and an HTTP/SSE daemon. The requested additions are substantial: the scheduler is not a calendar scheduler; externally mirrored tasks currently conflict with a source-code assumption that the internal list owns truth; and a remote daemon cannot be achieved safely by exposing its existing loopback port. Linear's agent assignment is represented as a delegate, not a human assignee. The existing task status model includes a backlog category even if a particular space has no backlog column.

- [Browser automation and visual feedback](browser.md)
- [Automations, workflows and factory dispatch](automation.md)
- [Linear and GitHub task synchronization](trackers.md)
- [Remote Linux daemon](remote.md)

The central architectural split is durable external event ingestion and task cache → opt-in factory trigger → existing or durable workflow execution. Scheduling can share execution and history with factories but need not wait for a workflow language. Remote Linux is independently valuable; it also makes unattended work useful while a laptop is off. Browser automation is independent, though a remote Linux browser introduces a separate display and transport decision. GitHub Issues is a possible second provider, not a prerequisite for Linear.

Open decisions: exact remote installation/authentication and upgrade model; cloud webhook ingress versus polling for machines behind firewalls; ownership and offline conflict policy for each mirrored field; what existing tasks do when a trigger is enabled; workflow authoring and side-effect replay; browser access to signed-in sessions; and how users identify a factory. Recommendations in the pages are directions for future scoping, not a settled implementation plan.

Evidence: `README.md`, `packages/protocol/src/domain.ts`, `apps/daemon/src/domain/tasks.ts`, `apps/daemon/src/runs/scheduler.ts`, `apps/daemon/src/http/server.ts`, `apps/desktop/src/main/daemon.ts`, BB's [browser guide](https://getbb.app/guides/agent-browser), [workflows](https://getbb.app/marketplace/workflows), [automations](https://getbb.app/guides/run-an-agent-on-a-schedule), [Linear agent docs](https://linear.app/developers/agents), and [Orca's run modes](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/ways-to-run.mdx).

Limits: source inspection and public documentation only; no live BB, Linear, GitHub, remote Linux, browser or provider flow was run. The inspected paths cannot prove a capability is absent throughout the entire repository. Provider documentation and product behavior can change. No implementation or runtime validation was requested.
