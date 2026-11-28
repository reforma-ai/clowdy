# GitHub Issues as an optional task source

Snapshot: 2026-11-28. Scope: assess GitHub Issues against the proposed external task cache and Linear, without committing to a provider or implementing it.

GitHub is viable for repository-centered teams, but it adds installation and credential infrastructure, incomplete status mapping, and recovery from webhook gaps. The existing Clowdy external reference is a link, not a cache; its task operations also maintain local relationships that a remote deletion must not silently erase. GitHub Issues support is independent of Linear. Recommend proving the common cache contract first, then a read-only, explicitly selected repository pilot if there is demand.

- [Provider API, authentication, events and lifecycle](github.md)
- [Clowdy fit, comparison, bounded proposal and checks](clowdy-fit.md)

Important sources: `packages/protocol/src/domain.ts` (`Task`, `TaskExternalRef`), `apps/daemon/src/domain/tasks.ts` (`createTask`, `updateTask`, `deleteTask`), `apps/daemon/src/db/tasks.ts` (`upsertTask`), and `apps/daemon/src/http/server.ts` (`127.0.0.1` listener). [GitHub Issues REST](https://docs.github.com/en/rest/issues/issues), [webhook failures](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries), and [Linear webhooks](https://linear.app/developers/webhooks) were checked on the snapshot date.

Open decisions: is repository-level issue sync wanted, for which users and hosts? Is a hosted app/ingress acceptable, or must the daemon work without one? Which fields, write permissions, conflict rules, and deletion/retention behavior are acceptable? Should GitHub Projects, preview issue statuses, comments, sub-issues or dependencies ever be in scope? Who owns and operates an app private key and data ingress?

Limits: documentation and selected source paths only; no sync was run, no GitHub App installed, and no disposable test repository was established. `gh auth status` succeeds but does not establish a safe disposable repository; no remote issues were modified. Neither the entire repository nor GitHub Enterprise Server compatibility was audited. Provider behavior, preview availability, quotas, and API versions can change. Existing cache design remains a proposal, not a verified implementation.
