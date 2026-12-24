# Task Outputs Model (Files, PRs, URLs, and Docs/Builds)

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Replace task References with a unified Outputs model supporting repo files/folders, PR links, arbitrary HTTPS URLs, and doc/build Results, removing manual addition UI while keeping human removal with undo.

**Approach:** Extend `TaskReference` / `BackendTaskReference` in `@clowdy/protocol` into a simple union supporting repo files/folders (`kind?: 'file'`) and HTTPS URLs/PR links (`kind: 'url'`) (Stage 1), support URL/PR outputs in local daemon & backend storage + agent/CLI tools + location PR syncing (Stages 2 and 3), and update the app UI to render `Outputs` (including `doc`/`build` Results while leaving diffs/commits/checks in `Results` and checkout/branch in `Work locations`) with no manual Add UI and preserved `×` removal (Stage 4).

**Feature task:** `CLO-915`
**Research and specs:**
- `.briefback/task-outputs/research/index.md`

**Decisions**

- Rename `References` to `Outputs` in the task panel UI.
- Support files/folders, PR links, arbitrary HTTPS URLs, and `doc`/`build` Results inside `Outputs` (leaving `diff`/`commit`/`check` in `Results` and checkout/branch/chat in `Work locations`).
- Remove the manual `+ Add file or folder` button, `ReferencePicker` popover, and manual Space path form; hide `Outputs` when empty; preserve human `×` removal with undo.
- Keep a simple model with no complex legacy data-backfill heuristics beyond clean schema upgrades.

**Assumptions**

- Starts after `CLO-910` (`CLO-912`, `CLO-913`, `CLO-914`) completes and lands so protocol, daemon, backend, and app edits do not collide.
- Existing `{ folderId, path }` objects remain valid `{ kind?: 'file', folderId, path }` variants so existing fixtures and CLI flags stay compatible without heavy migration code.

**Reuse:** `safePullRequestUrl` / HTTPS URL validation (`apps/daemon/src/domain/taskLocations.ts`, `packages/app/src/features/tasks/LocationsSection.tsx`), `useTaskArtifacts` (`packages/app/src/features/tasks/useTaskArtifacts.ts`), `GridList` / `RowActionButton` (`@clowdy/components/List`).

## Out of scope

- Manual UI form/picker for humans to add outputs from the task panel (deferred).
- Merging checkout/branch management or check/diff results into Outputs.

## Stage 1 — Protocol contract for task Outputs

**Depends on:** `CLO-912`, `CLO-913`, `CLO-914`.
**Stage task:** `CLO-916`
**Assignment:** Coordinating chat.

- [x] Complete
  - [x] Extend `TaskReference` & `BackendTaskReference` (aliased as `TaskOutput` / `BackendTaskOutput`) for `{ kind?: 'file'; folderId: string; path: string } | { kind: 'url'; url: string; title?: string }`
  - [x] Update `packages/protocol/src/commands.ts` validation for file and HTTPS URL outputs
  - [x] Verify `packages/protocol` typecheck and tests

**Done when:** `@clowdy/protocol` exports the file + URL output types and command validation passes typecheck and tests.
**Verify:** `cd packages/protocol && bun run typecheck && bun run test`
**Evidence:** Verified at working tree before Stage 1 commit: `bunx biome check packages/protocol/src/domain.ts packages/protocol/src/backend.ts packages/protocol/src/commands.ts packages/protocol/src/commands.test.ts` (exit 0), `cd packages/protocol && bun run typecheck` (exit 0), and `bun run test` (15 files, 505/505 passed, exit 0).

## Stage 2 — Backend Outputs storage, migrations, and agent tools

**Depends on:** Stage 1 (`CLO-916`).
**Stage task:** `CLO-917`
**Assignment:** Delegated `code` thread.

- [ ] Complete
  - [ ] Update `task_references` schema + SQLite/PostgreSQL upgrades (following `CLO-913`'s version +1) and `sqliteSchema.ts` to store `kind`, `url`, `title`
  - [ ] Validate HTTPS URL outputs in `backend/tasks/mutations.ts` and route schemas
  - [ ] Auto-record location `prUrl` as a URL output when set, and support URL outputs in `backend-task-tools.ts`
  - [ ] Verify daemon typecheck and backend tests

**Done when:** Backend SQLite/Postgres, import, mutations, location PR sync, and agent tools support file + URL outputs and pass tests.
**Verify:** `cd apps/daemon && bun run typecheck && bun test test/backend-tasks.test.ts test/backend-upgrade.test.ts test/backend-postgres-import.test.ts --timeout 20000`
**Evidence:** Pending.

## Stage 3 — Local daemon Outputs storage, validation, and agent tools

**Depends on:** Stage 1 (`CLO-916`).
**Stage task:** `CLO-918`
**Assignment:** Delegated `code` thread.

- [ ] Complete
  - [ ] Support `{ kind: 'url', url, title? }` in `apps/daemon/src/domain/taskReferences.ts` and `tasks.ts`
  - [ ] Auto-record location `prUrl` as a URL output in `taskLocations.ts`
  - [ ] Support URL/PR outputs in `runs/task-tools.ts` and CLI (`cli/clowdy.ts`)
  - [ ] Verify daemon typecheck and local task tests

**Done when:** Local storage, validation, location PR sync, agent tools, and CLI support file + URL outputs and pass tests.
**Verify:** `cd apps/daemon && bun run typecheck && bun test test/task-references.test.ts test/task-locations.test.ts test/tools.test.ts --timeout 20000`
**Evidence:** Pending.

## Stage 4 — App Outputs section, docs/builds integration, and removal of manual add

**Depends on:** Stage 1 (`CLO-916`).
**Stage task:** `CLO-919`
**Assignment:** Delegated `code` thread.

- [ ] Complete
  - [ ] Rename `References` to `Outputs` (`packages/i18n` + `ReferencesSection.tsx` / `DetailPanel.tsx` / `ArchivedPanel.tsx`)
  - [ ] Remove manual Add button, `ReferencePicker` trigger, and inline Space path form; return `null` when empty; preserve `×` removal with undo
  - [ ] Render PR/URL outputs (with PR vs external link icon, click to open safely) and surface `doc`/`build` artifacts in `Outputs` (filtering them from `Results`)
  - [ ] Update tests and verify i18n build, typecheck, and Biome

**Done when:** `Outputs` displays files, PRs, URLs, and doc/build outputs with no manual add UI and preserved removal with undo, passing all checks.
**Verify:** `cd packages/i18n && bun run build && cd ../app && bun run typecheck && bun run test src/features/tasks/ReferencesSection.test.tsx src/features/tasks/DetailPanel.test.tsx src/features/tasks/taskView.test.ts src/features/backends/taskSource.test.ts`
**Evidence:** Pending.

## Integrated verification and delivery

**Verify:** Combined `packages/protocol`, `apps/daemon`, `packages/i18n`, and `packages/app` typecheck, Biome, and test suites + independent review (`review` role).
**Evidence:** Pending.
**Delivery:** Commit verified work to `clowdy/dev`.
