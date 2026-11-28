# Linear and GitHub task synchronization

## Current model

`packages/protocol/src/domain.ts` defines one optional `TaskExternalRef` (`provider`, `externalId`, `url`) and an `Actor` for providers. Its comment says the internal task list is the source of truth. `apps/daemon/src/db/tasks.ts` persists the external field as JSON and `src/domain/tasks.ts` validates parentage and dependencies within a space. This is a useful link, not evidence of a synchronization engine or provider cache. Existing GitHub support in `apps/daemon/src/git/pullRequest.ts` concerns pull requests, not proof of issue sync. `README.md` lists external task integrations as roadmap.

The user requests externally backed tasks with Clowdy acting as a cache. That changes the current source-of-truth assumption for linked tasks: define which provider owns which field, whether local-only tasks remain local, and where local run links and internal metadata live. One generic external reference is insufficient by itself to establish tenant/repository identity, sync position, conflict state or lifecycle semantics; exact schema is an implementation decision.

## Linear first

[Linear GraphQL API](https://linear.app/developers/graphql), [webhooks](https://linear.app/developers/webhooks), and [agent integration](https://linear.app/developers/agents), accessed 2026-11-28, describe issue access and change notifications. Linear's app integration uses OAuth `actor=app` and `app:assignable`; assigning an issue to that app sets the issue's **delegate**, while a human may remain assignee. Agent-session events require webhook configuration. Webhook signatures are HMAC of raw request bodies and the docs advise checking timestamp. A local loopback-only daemon cannot receive a public webhook without separately designed ingress. Polling and reconciliation may be viable; this research did not validate event coverage or latency guarantees.

For a linked scope, define initial import and paginated reconciliation, stable identity, project/team/status and label mapping, updates and deletes/archives, permission loss, rate limiting, sync health, and explicit write behavior. Protect pending local edits when external state moves; never claim real-time or exactly-once delivery without proving it. Distinguish Clowdy-authored comments from provider changes to prevent echoes and unwanted triggering. Provide idempotent deduplication and recovery after disconnect or restart. Support Clowdy's own child tasks and dependencies without silently deleting provider relationships that do not map.

## GitHub later if selected

[GitHub webhooks](https://docs.github.com/en/webhooks/about-webhooks) deliver events to an external server; issue metadata and project-board status may be separate concepts. Assess issue versus GitHub Projects scope, authentication and installation permissions, pagination, event verification and reconciliation independently from Linear. Do not assume the existing GitHub pull-request integration grants issue permissions.

Check initial import and repeated sync, independent local/provider edits to the same field, duplicate and reordered notifications, API write failure and rate limits, deletion and permission revocation, offline recovery, app uninstall and a task linked to an active run. OAuth installation and actual provider behavior were not exercised.
