# Task work locations

**Goal:** Show where current task changes can be found, including the working chat and any explicitly associated pull request.

**Approach:** Store independently mutable location records, publish them with task state, and resolve checkout status from the declared place. Expose the same records to agents and the task detail.

**Decisions**

- Agents declare and maintain locations explicitly; creation links never imply a location and existing links are not backfilled.
- Multiple locations coexist. Add, update and remove target individual IDs so stale reads cannot replace another agent's entries.
- Each location retains its chat, checkout path and explicit pull request even when the chat or checkout disappears. Validate external links before opening them.
- Show the branch read from the checkout when available; otherwise show missing or unavailable. Keep the full path behind details.

**Reuse:** `apps/daemon/src/db/tasks.ts`, `apps/daemon/src/domain/tasks.ts`, `apps/daemon/src/runs/task-tools.ts`, `apps/desktop/src/renderer/features/tasks/DetailPanel.tsx`.

Stages 1 and 2 form one combined review and commit boundary: branch resolution and safe opening complete the storage-to-display contract.

## Stage 1 — Persist and maintain locations

**Depends on:** None.

Add a migration and per-entry storage, expose scoped mutations and reads through the protocol, agent tools and task CLI, and publish task updates atomically. Preserve explicitly supplied PR links independently of checkout availability.

- [x] Complete
  - [x] Migration and per-entry storage survive restart and unrelated task updates
  - [x] Scoped add, update and remove operations and agent/CLI access
  - [x] Agent guidance explains when to maintain entries

**Files:** `apps/daemon/src/db/migrations.ts`, `apps/daemon/src/db/tasks.ts`, `apps/daemon/src/domain/tasks.ts`, `apps/daemon/src/commands/task.ts`, `apps/daemon/src/runs/task-tools.ts`, `apps/daemon/src/cli/args.ts`, `packages/protocol/src/domain.ts`, `packages/protocol/src/commands.ts`, `packages/system-skills/skills/orchestrate/SKILL.md`, `packages/system-skills/skills/thread/SKILL.md`, and focused daemon tests.

**Done when:** Multiple entries persist across restart and are accessible and individually mutable through the agent interface and CLI.
**Verify:** Focused daemon migration, operations and CLI/tool tests.
**Review:** Independently reviewed with Stage 2; task comments record the findings and fixes.
**Checks:** Integrated affected gate passed on the combined tree; task comments record the revision, commands and candidate limits.

## Stage 2 — Display current places

**Depends on:** Stage 1.

Show each declared place in task detail with a working-chat link, actual branch or honest unavailable status, and safe explicit PR link. Hide the path in details and preserve the display for archived tasks.

- [x] Complete
  - [x] Current branch, missing checkout and explicit PR are visible in task detail
  - [x] Focused UI checks cover multiple entries and unavailable places

**Files:** `apps/desktop/src/renderer/features/tasks/LocationsSection.tsx`, `DetailPanel.tsx`, `ArchivedPanel.tsx` and their tests; `apps/daemon/src/domain/taskLocationState.ts`, `apps/daemon/src/http/routes.ts`, `packages/protocol/src/api.ts`; `apps/desktop/src/main/security.ts` and its tests.

**Done when:** A user can reach each declared working chat and PR and distinguish an unavailable checkout from a current branch.
**Verify:** Focused task-detail tests and an isolated candidate flow; parent runs integrated checks.
**Checks:** Integrated affected gate passed on the combined tree; task comments record the revision, commands and candidate limits.
