# Linear factory dispatch research

Snapshot: 2026-11-28; repository HEAD `cf5c9466837683199efe4debc862dfe2e98d6f4d`. Scope: delegation, issue status and label triggers, Linear sessions, delivery, identity and the existing Clowdy task/run contracts for CLO-287.

Linear represents an agent as a workspace app user and issue **delegate**, separate from the human assignee. A delegation creates an `AgentSessionEvent`; status and label routes need issue change ingestion and a rule engine. Those paths can describe the same work, so deduplication must cross event types and survive restarts. Linear expects a fast acknowledgment and a session activity even when a local daemon is offline or a run is queued. Clowdy currently listens only on loopback and its existing task and thread links do not supply durable external dispatch identity.

- [Linear agent, events and credentials](linear.md): documented APIs, timing, stop and reporting
- [Clowdy contracts, dispatch risks and checks](clowdy.md): current source, integration boundaries, ranked next steps and product decisions

Key sources: [Linear agents](https://linear.app/developers/agents), [agent interactions](https://linear.app/developers/agent-interaction), [webhooks](https://linear.app/developers/webhooks), `apps/daemon/src/commands/task.ts`, `apps/daemon/src/runs/service.ts`, `packages/protocol/src/domain.ts`. CLO-284 and CLO-285 were both In progress at inspection; their eventual contracts may differ from current code.

Open decisions include the public ingress and offline acknowledgment model, existing-match policy, cancel/reassign semantics, status writeback, and how multiple sessions and rules relate to one execution. See the topic pages for specifics.

Coverage limits: source and official public documentation inspection only. No real Linear workspace, credentials, webhook, running app, API mutation, or end-to-end factory flow was exercised. Search of the relevant daemon and protocol paths is not a proof of absence throughout the repository. Webhook event payload details, access scopes and retry identity must be checked against the live schema and a test workspace before implementation.
