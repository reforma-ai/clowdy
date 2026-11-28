# Unattended automations research

Snapshot: 2026-11-28, Clowdy source at `cf5c9466837683199efe4debc862dfe2e98d6f4d`. Scope: one-time and recurring agent or script jobs, durable scheduling and history, recovery, concurrency, permissions and observability; compare BB Automations with Clowdy. This is research for `CLO-282`, not implementation or a completion claim.

Clowdy already persists agent runs and their streams, recovers waiting runs and limits concurrent execution. Its scheduler is a slot allocator, not a clock or durable occurrence queue. A separate schedule and occurrence record, with atomic dispatch and a restart policy, is needed to make unattended jobs observable and avoid duplicate launches. BB provides a useful product reference, including script checks and a single catch-up after wake; its public material does not establish its internal delivery guarantees.

- [Clowdy execution and design implications](clowdy.md) — entry points, storage, restart, permissions, risks, ranked next steps and acceptance probes
- [BB Automations and platform sources](bb.md) — current documented features, differences and limits

Key sources: `apps/daemon/src/runs/scheduler.ts`, `runs/service.ts`, `runs/driver.ts`, `runs/threads.ts`, `db/migrations.ts`, `store.ts`, `packages/protocol/src/domain.ts`, and BB's [Automations](https://getbb.app/marketplace/automations) and [schedule guide](https://getbb.app/guides/run-an-agent-on-a-schedule), accessed 2026-11-28.

Open product decisions: what happens to missed occurrences and overlapping work; time zone and daylight-saving ambiguity; retry and uncertain side effects after interruption; script scope, host permissions and retention; unattended approval policy; whether disabling also stops active work; notification and history retention. See the topic pages for suggested checks and choices that affect implementation.

Limits: inspected source and public documentation only; did not run BB, a real agent, a real daemon automation, or tests. Search and selected paths do not prove repository-wide absence. No exhaustive UI, provider-specific permission behavior, script sandbox, OS sleep or clock-change audit. Findings describe the snapshot, not future behavior.
