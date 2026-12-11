# Stage 6 desktop checks

Baseline `4be298a5aae55f7621be8f95dc518646385f6175`, December 8, 2026.
Desktop changes are uncommitted in the shared Stage 6 worktree. Backend, protocol
and web changes visible during verification belong to the parallel implementation.
No dependencies, canonical plan, backend, protocol or web files were changed by
this desktop slice. Parent owns integration, independent review and commits.

## Behavior

- Native shared profile management reads `settings/resolved.canEditPolicy`, the
  existing Organization administrator authority. Ordinary exact-Space members
  retain profile reads, with Add and Edit disabled. Saves recheck authority before
  POSTing to the unchanged native AI member route. Failed reads or saves remove
  stale profiles and disable management. Account/connection changes invalidate
  the view; profile or authority changes close any open draft.
- The native profile section refreshes names, roles and instructions every ten
  seconds. Personal local profile editing retains its existing local command.
- Task sources refresh assignment lists on the existing three-second visible
  polling cycle even when the task revision stays unchanged. Assignee controls
  and board/list chips now observe changes directly. Archived profiles retain
  historical labels while disappearing from new-assignment choices. A pick
  revalidates eligibility and source availability before submitting.
- A refused assignment-list read clears the board and cached names, invalidates
  overlapping reads and disables edits, including on credential revocation.
  Ordinary transport outages retain the existing cached-history behavior.
- Existing shared task-start refusal remains unchanged. Archived Spaces retain
  the Stage 5 backend archive/write boundary and navigation behavior. Assignment
  still sends only task data and creates no execution operation.

## Checks

All commands ran from this worktree using synthetic in-memory fixtures and
happy-dom; no running app, actual account, provider or user data was used.

- `bun run --cwd packages/icons build`: exit 0, generated ten icon packs
- `bun run --cwd apps/desktop test -- src/renderer/features/settings/projects/AiMembersSection.test.tsx src/renderer/features/backends/taskSource.test.ts src/renderer/features/tasks/DetailPanel.test.tsx`: exit 0, 79 tests across three files
- `bun run --cwd apps/desktop typecheck`: exit 0, renderer and scripts
- `bunx biome check apps/desktop/src/renderer/features/backends/{taskSource.ts,taskSource.test.ts} apps/desktop/src/renderer/features/tasks/AssigneeSection.tsx apps/desktop/src/renderer/features/settings/projects/AiMembersSection{,.test}.tsx`: exit 0, five files
- `git diff --check`: exit 0

The source polling suite gained distinct cases for unchanged-task-revision
profile rename/archive and side-read access removal. Existing polling and
revocation cases do not cover those paths. The new native profile component
suite covers refreshed profile identity/role, administrator downgrade, revoked
read clearing and absence of writes. The nearest settings suite is
`SharedPreferences.test.tsx`; it covers policy controls, not profile management.
Existing task-detail tests also verify local assignment and clearing.

Initial desktop types failed because generated icon declarations were absent;
a local icon build resolved that setup failure. An attempted open-dialog test
using native DOM click did not open the React Aria dialog in this harness; its
input assertion failed. That unsupported assertion was removed; final component
checks exercise the settings surface. No mutation/red-green cycle was run.

Self-reviewed the desktop diff; review caught and fixed a side-list race that
could repopulate machine names after a revoked read. Independent review remains
parent-owned. No full suite, native Electron layout/focus, open-dialog visual
flow, packaged app, Windows, real web-to-desktop session or external provider was
run. Backend tests must independently verify permission enforcement and archived
Space write refusal, including a permission change between preflight and POST.
