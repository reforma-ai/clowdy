# Proposed boundary: backend, worker, desktop

## Three roles, not necessarily three packages

The current daemon already combines the control plane (projects, tasks and shared metadata) with the execution plane (local agents and OS resources). Extract the former as a service with its own data and public collaboration API; leave the latter a per-user machine runtime. Desktop remains the UI shell and connects to both roles. The same installer can bundle them and select roles: solo defaults to an embedded/local backend and worker; personal remote adds workers on the user's other machines; team mode attaches to the company's backend and optionally starts a local worker.

```
           Desktop A      Desktop B
                |             |
                +------ shared backend -------+
                        team data             |
                        memberships           |
                        activity index        |
                      /           \\           |
          Worker A (Mac mini)   Worker B (Linux VM)
              |                    |
         ACP clients           ACP clients / local inference
         local files           local files
         local provider auth   local provider auth
```

Desktop can use the backend as entry point and route worker-specific operations over an authorized worker connection. A trusted direct path may optimize terminal/file streaming where the same authorization is preserved. Workers maintain outbound connections so a company backend need not reach private laptop addresses or require exposing ports. Private overlay connections are still useful for personal deployments and bootstrapping without a central service.

A backend is not a proxy for arbitrary shell rights, certainly not a shared SSH account. Data authority and operation authority are separate: membership in a team task space does not give access to the worker's files, provider account, credentials or terminal.

## What the control plane owns

A team (tenant), member identity, role/membership, logical project ID, folder definitions and allowed user/worker bindings; task status/numbering/comments/dependencies; execution references and routing IDs; user and team settings within explicit scope; event cursor, conflict checks and audit records. For a chat, record logical chat ID, creator, project, selected worker ID, routing and sharing policy, and desired operation state (pending locally vs accepted vs actual running).

Worker capabilities are advertisements, not central guarantees. A worker advertises available models/providers, reachability, load and project placement without secrets; a requested execution is accepted or rejected there. Provider quotas can differ by account and multiple workers can share an account; global coordination may eventually model account-scoped quotas but must not guess that an engine name identifies a quota. Worker retains the final scheduler and capacity checks. Browser UI/device capabilities may be on the desktop rather than worker; do not assume every feature travels with the worker.

## Typical flow

1. Alice and Bob join a company project with independent memberships. Their project is a stable team object, not the path to repository on either machine. Alice maps folder A to /Users/alice/code, Bob to /work/repo. Additional repositories and manually linked local-only folders are supported explicitly.
2. Alice creates a task; backend allocates its human key and broadcasts an event. Bob sees the same task on his laptop. He requests a run on his VM. Backend checks member/project permissions and task assignment, reserves the execution identity. Worker validates the mapped checkout, local account and capabilities, creates its workspace/chat/run, then returns accepted or rejected.
3. Worker drives ACP and reports chat/run summary and shareable transcript updates. Agent task tools call the backend on the actual behalf of this run/member. Central task mutations are subject to the same invariants as desktop mutations.
4. Alice and Bob see task status and the run link. If Bob chooses to share the transcript, Alice sees approved history even while his VM is offline. Viewing the history does not allow her to continue Bob's ACP session or access VM files. A continuation remains routed to Bob's worker/account; a handoff to another worker creates a new session with portable context, not a silent live migration.
5. Backend goes down: accepted local work can continue and retain durable results. Shared task changes cannot be claimed committed without backend acknowledgment. New globally exclusive work waits for coordination. On reconnect the worker reconciles accepted runs and sends durable status/transcript updates. The UI shows disconnected, last result and pending changes rather than erasing the board.

## Alternatives and trade-offs

| Model | Advantages | Limit |
|---|---|---|
| Connect to many independent full daemons | Smallest change for one user; no new infrastructure | Separate boards/task numbers; project matching cannot be reliably inferred; no shared membership |
| Central tasks only | Smallest useful team service; no automatic history upload | Must still globalize identity, assignment, task links, comments, references and run index if task starts/active runs are coordinated; private history unavailable offline |
| Central collaboration plus shareable chat history | Shared activity, switching clients feels seamless, auditable handoffs, backup | Permissions, retention/redaction, artifact transfer, stream batching, cursor consistency and offline semantics |
| Central full daemon incl execution state | Single database and easy conceptual UI | Files, actual process state, secrets, interactive sessions, limits and recovery fundamentally tied to workers; network partitions become dangerous and user-private runtime becomes shared service |

Recommended initial boundary is tasks + project identity + a thin chat/run routing index. Architect event contracts so a subsequent explicitly shareable transcript projection does not require redesign. Avoid making full transcript central by default: individual agent conversations can contain commercially or personally sensitive data. Keep private chats private. Decide whether task-linked conversations are shared automatically, shared individually, or summarized only with the user.

## Why not a rewrite?

The useful seam is metadata service vs local runtime. Existing ACP adapters, queue/driver, terminal and Git services, project folder UI, provider login and packaging are substantial working components and don't need to be replaced just to centralize tasks. Existing synchronous domain functions and SQL are coupled to Store; extraction must introduce an async service boundary. Start with a local adapter preserving behavior and a network adapter for team mode. A full new backend can eventually use different storage, but don't place asynchronous cross-node calls inside the synchronous SQLite transaction. Every cross-authority operation is a workflow with durable identity and explicit state, not a distributed transaction.

TypeScript/Bun is the least disruptive first choice: existing protocol, validation and domain types are TS and Bun is already shipped. For single-process/small-team service, SQLite can remain an option with one authoritative server process and local disk. For a company-hosted or managed multi-replica backend, Postgres is the natural relational authority candidate, not a shared mounted SQLite file. The choice of HTTP framework (Bun native routes vs Nest) is independent of identity/ownership and should follow deployment, observability and operator requirements. Rust is reasonable for future resource-constrained host/runtime needs but introduces a dual-language contract and offers no inherent benefit to task invariants. Reforma can become an identity/storage/hosting integration once requirements are clear; do not require it for the first self-hosted backend.
