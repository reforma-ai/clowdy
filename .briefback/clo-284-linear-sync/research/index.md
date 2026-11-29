# Linear issue synchronization research

Snapshot: 2026-11-28. Clowdy source inspected at `cf5c9466837683199efe4debc862dfe2e98d6f4d`. Scope: selected Linear issues as locally usable Clowdy tasks, with Linear authoritative for mirrored fields. This is research for `CLO-284`, not an implementation or acceptance report.

Clowdy already persists task records and emits updates, but its protocol explicitly calls the internal list the source of truth. Its task commands write directly to local state. An external reference is display metadata, not a sync identity or connector. Linear exposes cursor-based GraphQL queries, mutations and webhooks; its webhook consumer must have a public HTTPS address, whereas the current daemon binds loopback. A polling-first connector is a plausible private-daemon baseline, but deletion detection, freshness and write conflicts need contracts before it can be trusted.

- [Clowdy task ownership and mapping](clowdy.md): data flow, field coverage and destructive local operations
- [Linear API and synchronization](linear.md): import, incremental recovery, mutations, OAuth and webhook delivery

## Ranked next steps

1. Decide the selection boundary, mapping of Linear workflow states and labels, local-only fields, deletion and disconnected-write behavior. Establish expected freshness and whether a hosted relay is acceptable.
2. Validate the live Linear schema and a disposable workspace: query filters, archived and deleted visibility, pagination under concurrent edits, and write preconditions. Do not promise lossless sync or compare-and-swap based on these docs alone.
3. Design stable connection/organization/issue identity, transactional checkpoints and idempotent reconciliation; define a visible stale/error state and safe recovery. Treat offline edits as explicit pending proposals or reject them until a conflict policy exists.
4. Verify OAuth callback, protected credential storage and rotation for desktop and remote deployments; compare scheduled polling with a separately secured relay. Keep the existing daemon loopback-only unless a distinct secure remote-access design is approved.
5. Exercise the acceptance matrix in [Linear API and synchronization](linear.md), including duplicates, out-of-order changes, disappearing selection, authorization loss and recovery.

## Open product decisions

Which workspaces, teams and issues are selected; whether selection is dynamic; exact status mapping including triage and multiple states per category; which edits are offered in Clowdy; whether local comments, parent links, dependencies and archive remain local; how remote deletion, permissions loss and disconnect affect task history and running agents; how stale data and pending/conflicting edits appear; and acceptable polling latency, load and hosting cost. A mapping from multiple Linear states to one local status can be lossy on write-back.

## Coverage and limits

Read the existing [tracker research](../../agent-factory/research/trackers.md), current task domain, database, protocol, command and HTTP paths and official Linear sources linked in the topic pages. The source search found no Linear connector in the inspected daemon paths; it does not prove none exists elsewhere. No real Linear workspace, live GraphQL schema, credentials, webhook, UI, tests or concurrent synchronization were exercised. This research does not establish exact provider guarantees for complete deletion detection, ordering, conditional mutation or snapshot isolation. The task was observed as In progress despite the brief describing To do; no status was changed.
