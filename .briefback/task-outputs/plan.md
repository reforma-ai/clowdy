# Task Outputs Model (Files, PRs, URLs, and Docs/Builds)

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Replace task References with a unified Outputs model supporting repo files/folders, PR links, arbitrary HTTP(S) URLs, and doc/build Results, removing manual addition UI while keeping human removal with undo.

**Approach:** Extend `TaskReference` / `BackendTaskReference` in `@clowdy/protocol` into a simple union supporting repo files/folders (`kind?: 'file'`) and HTTP(S) URLs/PR links (`kind: 'url'`) (Stage 1), support URL/PR outputs in local daemon & backend storage + agent/CLI tools + location PR syncing (Stages 2 and 3), and update the app UI to render `Outputs` (including `doc`/`build` Results while leaving diffs/commits/checks in `Results` and checkout/branch in `Work locations`) with no manual Add UI and preserved `×` removal (Stage 4).

**Feature task:** `CLO-915`
**Research and specs:**
- `.briefback/task-outputs/research/index.md`

**Decisions**

- Rename `References` to `Outputs` in the task panel UI.
- Support files/folders, PR links, arbitrary HTTP(S) URLs, and `doc`/`build` Results inside `Outputs` (leaving `diff`/`commit`/`check` in `Results` and checkout/branch/chat in `Work locations`).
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
**Assignment:** Delegated `code` thread (`cht_01MAMJZV855CHGX1C5SW0NXJFQ`).

- [x] Complete
  - [x] Update `task_references` schema + SQLite/PostgreSQL upgrades (v39) and `sqliteSchema.ts` to store `kind`, `url`, `title`
  - [x] Validate HTTP(S) URL outputs in `backend/tasks/mutations.ts`, `backend/tasks/references.ts`, and route schemas
  - [x] Auto-record location `prUrl` as a URL output when set, and support URL + `[Title](https://...)` outputs in `backend-task-tools.ts`
  - [x] Verify daemon typecheck and backend tests
  - [x] Independent review & integration (paired with Stage 3)

**Done when:** Backend SQLite/Postgres, import, mutations, location PR sync, and agent tools support file + URL outputs and pass tests.
**Verify:** `cd apps/daemon && bun run typecheck && bun test test/backend-tasks.test.ts test/backend-upgrade.test.ts test/backend-postgres-import.test.ts --timeout 20000`
**Evidence:** Fixed all 5 review findings and re-reviewed cleanly by `cht_01MAMKKYDK7CWE2B93K37ZSNCV` (Passed, 0 open findings, SQLite + Postgres HTTP mutations verified): Biome check clean on 14 files; daemon `typecheck` exit 0; `backend-tasks`, `backend-upgrade`, and `backend-postgres-import` passed 86/86 (573 assertions) with disposable PostgreSQL. Marked `CLO-917` Done.

## Stage 3 — Local daemon Outputs storage, validation, and agent tools

**Depends on:** Stage 1 (`CLO-916`).
**Stage task:** `CLO-918`
**Assignment:** Delegated `code` thread (`cht_01MAMJZV3R1JAMZAKZJTGNQHV2`).

- [x] Complete
  - [x] Support `{ kind: 'url', url, title? }` in `apps/daemon/src/domain/taskReferences.ts` and `tasks.ts`
  - [x] Auto-record location `prUrl` as a URL output in `taskLocations.ts`
  - [x] Support URL/PR outputs in `runs/task-tools.ts` and CLI (`cli/clowdy.ts`)
  - [x] Verify daemon typecheck and local task tests
  - [x] Independent review & integration (paired with Stage 2)

**Done when:** Local storage, validation, location PR sync, agent tools, and CLI support file + URL outputs and pass tests.
**Verify:** `cd apps/daemon && bun run typecheck && bun test test/task-references.test.ts test/task-locations.test.ts test/tools.test.ts --timeout 20000`
**Evidence:** Fixed both CLI nested-parentheses and post-normalization 2048-char PR bounds findings and re-reviewed cleanly by `cht_01MAMKKYDK7CWE2B93K37ZSNCV` (Passed, 0 open findings): Biome check clean on 9 files; daemon `typecheck` exit 0; `task-references`, `task-locations`, `tools`, and `cli` passed 165/165 (exit 0). Marked `CLO-918` Done.

## Stage 4 — App Outputs section, docs/builds integration, and removal of manual add

**Depends on:** Stage 1 (`CLO-916`).
**Stage task:** `CLO-919`
**Assignment:** Delegated `code` thread (`cht_01MAMK6614396MD2THAF48FX61`) + coordinator polish (borderless Parent above title, real ancestor breadcrumbs).

- [x] Complete
  - [x] Rename `References` to `Outputs` (`packages/i18n` + `ReferencesSection.tsx` / `DetailPanel.tsx` / `ArchivedPanel.tsx`)
  - [x] Remove manual Add button, `ReferencePicker` / `referenceOptions`, and inline Space path form; return `null` when empty; preserve `×` removal with undo
  - [x] Render PR/URL outputs (PR vs link icon, safe external URL opening) and surface `doc`/`build` artifacts in `Outputs` (filtering them from `Results`)
  - [x] Place borderless `Parent` above title and update panel breadcrumbs to show real ancestors (open parent task on click) without duplicating scoped `Details`
  - [x] Independent review & integrated verification

**Done when:** `Outputs` displays files, PRs, URLs, and doc/build outputs with no manual add UI and preserved removal with undo, passing all checks.
**Verify:** `cd packages/i18n && bun run build && cd ../app && bun run typecheck && bun run test src/features/tasks/ReferencesSection.test.tsx src/features/tasks/DetailPanel.test.tsx src/features/tasks/taskView.test.ts src/features/backends/taskSource.test.ts`
**Evidence:** Reviewed by `cht_01MAMVSJ968CFVGSCCYSEX1ESJ` (Passed, 0 blocking findings; low findings fixed: titled PR descriptions now include host, and artifact retry error says `Outputs did not load`). Rebuilt `packages/i18n` (exit 0), `bunx biome check` across changed files (exit 0), `packages/app` `typecheck` (exit 0), and 9 focused test files (`taskReferences`, `ReferencesSection`, `ScreenArchived`, `DetailPanel`, `ScreenScope`, `taskView`, `taskUndo`, `taskSource`, `fixtureTasks`) passed 346/346 (exit 0). Marked `CLO-919` Done.

## Integrated verification and delivery

**Verify:** Combined `packages/protocol`, `apps/daemon`, `packages/i18n`, and `packages/app` typecheck, Biome, and test suites + independent reviews (`cht_01MAMKKYDK7CWE2B93K37ZSNCV`, `cht_01MAMVSJ968CFVGSCCYSEX1ESJ`).
**Evidence:** All 4 stages reviewed cleanly (0 blocking findings), Biome check exit 0, package typechecks exit 0, and focused protocol (505/505), daemon (backend + local SQLite/CLI/tools), and app (346/346 across 9 task/backend/fixture suites) suites passed on `clowdy/dev`. Visual browser inspection remains unchecked per policy.
**Delivery:** Committed stage-by-stage to `clowdy/dev` (`CLO-915`..`CLO-919` Done).
