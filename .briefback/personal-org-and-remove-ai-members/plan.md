# Remove AI members and tighten Personal organization Space sharing

Parent task: `CLO-966`

## Decisions (Settled)

- **Drop AI members completely:** Remove all AI member code, protocol types/schemas/routes, desktop/web UI, i18n keys, Bruno requests, tests/fixtures, and backend DB tables (`space_ai_members`, `task_ai_assignees`) with clean SQLite & Postgres migrations (`SCHEMA_VERSION` 39 -> 40). Revisit only when designing full software factories.
- **Forbid inviting people to Personal organizations:** Both backend API/store and UI (`OrganizationPage` / `PeoplePage`) disallow inviting or adding other members to a `personal_organizations` team. In a `Personal` organization, the UI explains that it is personal and offers a direct button to create a team organization to share Spaces.
- **Always show Organization in Space settings + Create & Move:** In `ProjectDetail`, always render the `Organization` row for non-personal cloud Spaces (even when `admin.organizations.length === 1`), with a direct action to create a new organization and move the Space into it (`targetTeamId`), in addition to switching between existing admin organizations.
- **Ask target organization on Space create/sync:** When creating or syncing a Space while connected to a backend where the user is admin of multiple organizations (e.g. `Personal` plus team orgs), ask/let the user select the target organization instead of silently hardcoding `Personal`.

## Stages

- [x] **Stage 1 (`CLO-967`)**: Remove AI members across protocol, i18n, UI, daemon, backend SQLite/Postgres schemas (migration v39 -> v40), Bruno requests, docs, and tests.
  - Check: `bun run typecheck`, `bun run lint`, focused daemon tests (`backend-tasks.test.ts`, `backend-upgrade.test.ts`, `backend-access.test.ts`, `backend-browser-admin.test.ts`, `backend-space-delete.test.ts`, `backend-tasks-runtime.test.ts`), and `@clowdy/app` tests (`FilterPopover`, `CreateTaskDialog`, `ScreenBackend`, `DetailPanel`, `ProjectsPage`, `WebAdminSettings`, `taskSource`), `apps/web` (`WebWorkspace`).
- [x] **Stage 2 (`CLO-968`, depends on `CLO-967`)**: Personal organization & Space sharing UX:
  - Backend: reject inviting/adding other users to `personal_organizations` in `invitations.ts` and `organizations.ts` (keep owner membership untouched).
  - UI `OrganizationPage`: when `organization.personal` is true, replace `People` / `Invite` UI with a clear card explaining personal orgs + action to create a team organization.
  - UI `ProjectDetail`: always show `OrganizationRow` for non-personal cloud Spaces; add "Create organization and move" action with partial-failure retry reuse and active-org switch.
  - UI `AddProjectForm` (`MachineAddProjectForm`) & `SpaceSyncRow` (`prepareRemoteSpace` / `prepareSpaceForMachine` / `RootStore.addProject`): fetch current admin teams and let the user choose target organization when multiple admin organizations are available.
  - Check: focused backend tests (`backend-invitations`, `backend-space-personal-icons-move`, `backend-access`, `backend-browser-admin`) and app tests (`WebAdminSettings`, `ProjectsPage`, `projectDialogs`, `SpaceBackendSection`, `backendActions`), `apps/web` (`WebWorkspace`), plus `typecheck` & `lint`.
- [x] **Review & Verify**: Independent code review (`cht_01MASREPY759XYQFPXWAKEXQYP`) completed, all 4 review findings fixed and covered by tests, and integrated `typecheck`, `lint`, daemon, app, and web checks passed.
