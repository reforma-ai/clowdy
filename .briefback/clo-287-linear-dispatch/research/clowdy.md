# Clowdy dispatch boundaries

Snapshot: 2026-11-28, HEAD `cf5c9466837683199efe4debc862dfe2e98d6f4d`. This is a source inspection, not an implementation design or proof of runtime behavior.

## Current source

- `packages/protocol/src/domain.ts` defines `TaskExternalRef` (`provider`, `externalId`, optional `url`) and says the internal task is source of truth. `Task` has no label, delegate or provider-tenant field. `TaskStatusCategory` includes `backlog`, `todo`, `active`, `review`, `done`, `canceled`; status names are free text. `ChatTaskLink` and `RunTaskLink` are many-to-many. The source-of-truth comment conflicts with CLO-284's requested Linear-owned mirrored fields.
- `apps/daemon/src/db/tasks.ts` persists one external reference as JSON. `apps/daemon/src/domain/tasks.ts` exposes `linkChatTask` and `linkRunTask`. A URL/issue ID alone does not encode installation, session, rule or dispatch generation.
- `apps/daemon/src/commands/task.ts` `task.start` starts a chat from a task and normally refuses another active run unless forced. `apps/daemon/src/runs/threads.ts` `ThreadService.spawn` requires a live caller and parent chat; it links assigned tasks and chat and creates the first message within a store transaction. Threads are not an independent public factory trigger. `ThreadService.stop` explicitly leaves descendant threads running. `apps/daemon/src/runs/thread-tools.ts` describes assignment, dependency waiting and notifications.
- `apps/daemon/src/runs/service.ts` `RunService` creates queued or dependency-blocked runs and links assigned tasks; `syncTasks` maps running work to active, finished to review, dead to todo. This may generate a provider write and trigger a rule if cache integration mirrors it. Inspect the finished CLO-284/285 contracts before relying on these details.
- `apps/daemon/src/runs/scheduler.ts` `Scheduler` gates existing runs by global, engine and project caps. It is not a durable external event queue. `apps/daemon/src/http/server.ts` binds `127.0.0.1` only.
- `apps/daemon/src/db/migrations.ts` version 15 drops the former `runs_idempotency` index and `idempotency_key` column. Earlier migration text is historical, not a usable current dispatch idempotency contract.

Search of `apps/daemon/src` and `packages/protocol/src` for Linear, webhook, delegate, trigger and idempotency found no Linear-specific integration or factory ingestion in those inspected paths. Changes in concurrent CLO-284/285 work can supersede this snapshot.

## Risks and ranked next steps

1. Agree with CLO-284/285 on one normalized event/cache contract: organization + installation + immutable issue IDs, source version, old/new status and labels, app delegate ID, actor/origin and durable event identity. Maintain the local task, chat, run and Linear session mappings through restarts, deletion and access changes. Preserve transitions before cache coalescing; polling only the latest snapshot cannot recover every intermediate transition.
2. Define a durable dispatch claim for an issue and eligible episode across delegation, status and label rules. Make claim and local run creation atomic where possible; if separated, persist recoverable intent and reconcile. Delivery dedup alone cannot suppress two different events for one issue. A unique claim does not by itself make external activities or run side effects exactly once; reconcile ambiguous mutation results and restart gaps. Test concurrent deliveries, delayed/out-of-order updates, crash at each boundary, duplicate session and restart.
3. Decide ingress and acknowledgment independently of daemon availability. A durable receiver must authenticate, journal before success, route tenant safely, and meet Linear's five-second HTTP and ten-second session deadlines. Specify how it acknowledges queued/offline work without falsely claiming execution, plus recovery after expiry, revocation or disabled webhook.
4. Recheck eligibility at launch for dependency, access, status, label, delegate and cancellation changes. Record origin and explicit transitions to prevent status writes, proactive session creation, and retries from re-triggering work. Confirm how CLO-285's run ownership and CLO-284's conflict/writeback rules interact.
5. Route follow-up activity and stop signals to the mapped run; stop descendants and background effects explicitly, report honest completion/error and preserve the session link. Use a durable reporting outbox and reconcile uncertain provider writes; verify Linear's activity mutation behavior before assuming idempotency.

## Product decisions still open

- How to expose webhook ingress for a desktop/private daemon; who hosts it and what happens while offline or uninstalled?
- Do enabling rules dispatch already-matching issues, only future edges, or offer both? Which exact status IDs, label IDs, projects and teams are in scope? Is backlog-to-selected-todo a required edge?
- If delegation and multiple status/label rules overlap, what is one eligible episode, when may a completed or failed issue run again, and can a second Linear session join existing work? What happens on a mention?
- Does unassignment, changed label/status, archive, permission loss or rule disable stop queued and active work or only prevent new work? What is reported to Linear on each outcome?
- Which status and delegate writes are authorized, especially human delegation versus automation and a human assignee? How are local tasks, dependencies, review and external state reconciled?
- Should status/label pickup create an agent session proactively? What chat URL is usable across devices, and which progress details can leave Clowdy?

## Checks for implementation

Use a real authorized Linear test workspace: delegate with a human assignee; exercise a mention separately, backlog-to-selected-todo and label added, nonmatching transitions, multiple simultaneous matching rules, issue and session webhook overlap, duplicate and reordered deliveries, signature/timestamp rejection, app-authored writes, follow-up prompt and stop with descendants. Test a queued run whose issue loses eligibility, permission removal, revoked/expired credentials, ingress outage, retry/disabled webhook, crash and restart at receipt/claim/run/report boundaries, and completed versus failed reporting. Verify one eligible episode creates one linked run and that manual re-eligibility behaves according to the chosen policy. Test recovery using the actual CLO-284 and CLO-285 implementation; neither is complete in this snapshot.
