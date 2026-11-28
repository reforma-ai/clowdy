# Clowdy fit and evaluation

Snapshot: 2026-11-28. This is a bounded evaluation, not an approved implementation plan.

## Current code and the proposed cache

- `packages/protocol/src/domain.ts`: `TaskExternalRef` holds only `provider`, `externalId`, and optional `url`; its comment names the internal list as source of truth. `Task` has local status, parent, dependencies, timestamps and one optional external reference. The available status categories include backlog, todo, active, review, done and canceled. This differs from the external-authoritative cache proposed in `.briefback/agent-factory/research/trackers.md`.
- `apps/daemon/src/db/tasks.ts`: `upsertTask` stores `external` as JSON. It does not by itself establish provider-scoped uniqueness, checkpoints, ownership, pending writes or tombstones.
- `apps/daemon/src/domain/tasks.ts`: `NewTask` and `TaskPatch` expose no external reference; `createTask` assigns a local key, checks relationships and emits a task event. `updateTask` checks status and relationships and forbids reopening an archived task until restored. `deleteTask` removes links and comments, removes dependencies on the task and moves children up. An imported issue disappearing must not be routed to that destructive operation by default.
- `apps/daemon/src/http/server.ts`: the server binds `127.0.0.1`; GitHub cannot call this endpoint directly from the public internet.
- `apps/daemon/src/git/pullRequest.ts`: existing GitHub reads use `gh` for pull requests, with local caching and failure handling. This does not show issue sync or grant GitHub App installation permissions.

These observations are limited to the listed code paths. The investigation did not locate or verify a completed common cache or provider service. Confirm the final cache contract and any concurrent changes before implementing a provider.

## GitHub versus Linear

GitHub fits work already organized by repository and provides fine-grained installation scope. Linear offers workspace/team issue workflows and an explicit app delegate and agent-session model while a human stays assigned ([Linear agents](https://linear.app/developers/agents)). GitHub issue assignees should not be treated as equivalent to Linear delegation. The comparison does not establish a GitHub agent-session equivalent.

Both require paginated import, verified events, reconciliation and a decision on field ownership. Linear uses GraphQL cursor pagination and documents automatic webhook retries at 1 minute, 1 hour and 6 hours; GitHub does not automatically redeliver failures. Linear discourages polling, and its rate and complexity budgets are tied to authentication and plan ([Linear pagination](https://linear.app/developers/pagination), [webhooks](https://linear.app/developers/webhooks), [rate limits](https://linear.app/developers/rate-limiting), accessed 2026-11-28). Neither service guarantees that a disconnected local daemon has a complete event history; the shared cache must recover independently. GitHub Projects and the preview issue-status feature introduce a mapping choice that is separate from Linear's team workflow states.

## Ranked next moves if the product selects GitHub

1. Confirm demand, supported GitHub hosts and repository scope; finish a provider-neutral cache contract covering source identity, field ownership, unavailable versus deleted, local run/chat links, sync health, and durable recovery. Leave GitHub optional and independent of Linear.
2. Compare a locally authorized user-token pilot with an app installation and hosted broker/ingress: include operator, threat model, credential rotation, permissions, data retention and offline availability. Do not package a shared private key with the desktop client.
3. Pilot read-only import for explicitly selected repositories: issue title, body, URL, labels and open/closed plus reason; exclude pull requests and keep local workflow details separate unless a mapping is agreed. Use `state=all`, full paginated reconciliation, incremental scans with overlap and identity-based deduplication; do not claim snapshot completeness while data changes mid-pagination. Projects, preview statuses, comments, hierarchy and dependencies are out of this pilot.
4. Consider opt-in writes only after specifying per-field ownership and conflict handling: store the last observed provider version and pending local intent, refetch before writes, expose conflicts instead of silent last-writer-wins, verify responses, and retry without losing intent. A preflight read alone is not atomic compare-and-swap; verify supported conditional write semantics before claiming conflict prevention. Preserve local-only links on remote deletion or lost access.

## Checks before a go decision

Use an explicitly disposable repository and test principal; none was identified for this research. Check multi-page import including closed issues, PR exclusion, same issue number in two repositories, rename and transfer both within and outside granted scope, and status preview absence. Exercise concurrent edits to title/body and labels, a silently dropped field update, retry after write failure, and preservation of local child tasks, dependencies, comments and run links. Simulate duplicate and out-of-order webhooks, bad signatures, processing crash after receipt, missed deliveries past the redelivery window, offline restart and changes during pagination. Test 403/429 backoff, permission removal, repository deselection, app uninstall, 404 versus 410 and an active run at deletion. Check the real authorization flow and quota behavior on supported hosts before promising any service level.

Open decisions are listed in [the index](index.md). No live provider flow or runtime tests were performed; suggestions above are design hypotheses to validate, not an implementation commitment.
