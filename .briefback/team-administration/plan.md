# Team and Space administration

> Keep this plan current during implementation. Check a stage only after its acceptance criteria, review and commit. Record the tested revision and remaining gaps.

**Goal:** A self-hosted Clowdy user can set up a team, invite people and manage shared Spaces from the desktop app, with the same ordinary Space settings for local and shared work.

**Approach:** Extend the existing backend identity and membership service. Add one Teams page in Settings and keep Space-specific configuration in Settings → Spaces. The desktop continues to authenticate with a human account; server administration and machine execution have independent authority.

**Tasks:** `CLO-670` (parent `CLO-177`).

## Decisions

- A backend can host several teams. A Space belongs to exactly one team on exactly one backend. Each team can have several Spaces. Names are display labels, not identities.
- Keep three human administration levels: explicitly provisioned backend administrator, team administrator, team member. A backend administrator can create teams; a team administrator manages only their team. A user can belong to multiple teams. Ordinary members can see their team and permitted Spaces.
- Keep first-account/bootstrap provisioning on the server for the MVP. After bootstrap, use the desktop for routine administration. Never export the server's administrative credential into renderer settings or reuse a machine credential as a human identity.
- Invitations are explicit and revocable. The invited person receives their own account access. No shared team login, automatic access to another team or public registration.
- Use the existing local Personal team automatically. Do not introduce additional setup or a redundant Personal management page for a solo local installation. Show Teams when collaboration is available; team names have backend context when necessary.
- Shared AI members belong to their Space. Reuse the existing name, role, instructions and archive controls. Team administrators manage those profiles in shared Spaces; ordinary members can read eligible profiles and assign tasks. Local users continue to manage their own profiles.
- Keep team policy on the team page; individual Space overrides and personal preferences stay scoped to their existing surfaces. Reuse the current policy model and display effective values at the point of use.
- Keep the Machines page as the canonical machine management surface. The team page may show machines already shared with the team and link to that surface. Team administration does not create new machine access or execution capabilities.
- Archive Spaces rather than permanently deleting shared data in this MVP. Existing local Space behavior is unaffected. Maintain readable historical task and chat records under the same authorization rules.
- UI uses existing Settings layouts and concise labels, at most a title and subtitle per row. No new web admin panel.

## Out of scope

Cloud hosting, public registration, billing, SSO, custom permission roles, cross-backend data transfer, changes to execution routing or credential scopes for machines, automatic AI task pickup (Software Factories), and new GitHub integration controls. Existing CLI remains available for server maintenance.

## Current implementation

- `apps/daemon/src/backend/store.ts` persists users, teams, memberships and Spaces. Global provisioning is limited to the server administrator. Team membership already controls Space visibility; team admin can edit shared policies, but cannot administer membership via the ordinary client.
- `apps/daemon/src/backend/admin.ts` and `apps/daemon/server/README.md` describe server provisioning. The backend client already supports authenticated requests from the desktop.
- `apps/desktop/src/renderer/features/backends/BackendsPage.tsx` manages connections, not teams. `sharedSpaceDirectory.ts` lists authorized Spaces. `SpaceBackendDialog.tsx` supports backend selection.
- `apps/desktop/src/renderer/features/backends/SharedPreferences.tsx` exposes scoped preferences and permissions; `apps/desktop/src/renderer/features/settings/projects/AiMembersSection.tsx` manages persistent AI profiles (`CLO-667`). Tasks already support human and AI assignees (`CLO-666`, `CLO-667`).
- The present human account model is a server-issued member credential. No invitation UI exists. Profile and team changes must be enforced by the backend, not merely hidden in the renderer.

## Execution order

Stage 1 establishes the shared contract. Stage 2 follows on the same identity service. Stage 3 UI can start with fixtures once the contract is agreed. Stages 4 and 5 are separate feature slices; coordinate edits to shared backend files. Stage 6 integrates the completed slices. Tracker tasks are independently actionable; the integration prerequisites are recorded here to avoid idle workers awaiting a status transition.

## Stage 1 — Administrative identity and authorization

**Tasks:** `CLO-671`.

**Depends on:** None.

- [ ] Complete
  - [ ] Define human backend-admin entitlement and team-scoped roles using existing identities; keep server bootstrap and provisioning separate from member sessions.
  - [ ] Add team create/rename, role-aware directory reads and team membership metadata. Team admins can administer their own team only. Protect the final team administrator against accidental removal/demotion.
  - [ ] Confirm all mutations are checked on the server, with consistent access denial and no cross-team writes.

**Read / files:** `apps/daemon/src/backend/{store,server,admin}.ts`, `packages/protocol/src/backend.ts`, backend identity and settings tests. Extend existing service and protocol rather than a second store.

**Done when:** Disposable two-team backend fixtures prove permitted management and denied cross-team access, ordinary member denied writes, no machine principal administrative privileges, and bootstrap remains usable.
**Verify:** Focused daemon identity/authorization tests, protocol and daemon typechecks.
**Commits:** None yet.

## Stage 2 — People and invitations

**Tasks:** `CLO-672`.

**Depends on:** Stage 1.

- [ ] Complete
  - [ ] Team administrators can list members, invite a person, change their role, revoke an outstanding invitation and remove membership.
  - [ ] Invitations establish an individual account, expire and can be withdrawn. Existing account membership and repeat acceptance behave consistently. No public registration or export of a server-wide credential.
  - [ ] Removing membership immediately removes team access and assignment eligibility. Keep historical attribution.
  - [ ] Cover the normal sign-in/acceptance and member lifecycle with isolated fixtures; record the supported initial provisioning flow.

**Read / files:** `apps/daemon/src/backend/{store,server,admin}.ts`, `packages/protocol/src/backend.ts`, `apps/desktop/src/main/backends/` for the existing account connection boundary. No execution changes.

**Done when:** An administrator invites a second human, that individual can join and sees only permitted team data, and removal denies subsequent access. Revoked/expired invites cannot be accepted.
**Verify:** Focused backend membership/invitation and desktop connection tests with disposable identities.
**Commits:** None yet.

## Stage 3 — Team settings UI

**Tasks:** `CLO-675`.

**Depends on:** Stages 1–2, with UI design and fixture work independent of the backend implementation once the contract is agreed.

- [ ] Complete
  - [ ] Settings → Teams lists teams from connected backends with clear backend context and a detail page that follows the Spaces layout.
  - [ ] Team detail shows name, people and roles, invitations, Spaces, team policy, and already shared machines where useful. Reuse the existing shared policy controls on the new page; only admins can inspect or manage outstanding invitations. Administrative controls appear only for the corresponding human role. Invite flow includes a simple copy/share action and status.
  - [ ] Team selection, role changes and removal refresh UI; no stale private data or misleading Personal duplicate. Keep states concise.

**Read / files:** `apps/desktop/src/renderer/features/settings/SettingsWindow.tsx`, `apps/desktop/src/renderer/features/backends/{backendsStore.ts,SharedPreferences.tsx,MachinesPage.tsx}`, `apps/desktop/src/renderer/features/settings/projects/ProjectsPage.tsx`. Add a Teams feature within Settings using shared components; reuse existing dialogs and layout.

**Done when:** A team admin manages people and policy from Settings; a member sees appropriate read-only information. Visual check in light/dark and narrow layout.
**Verify:** Focused renderer and bridge tests; hidden Electron fixtures with two backends and same-named teams.
**Commits:** None yet.

## Stage 4 — Shared Space administration

**Tasks:** `CLO-676`.

**Depends on:** Stage 1 for roles and scoped authorization. Can proceed independently of Stage 2 and the Teams screen.

- [ ] Complete
  - [ ] Team admin can create a backend-only Space, rename it and archive/restore it. Team association is explicit and remains stable; no local folder is needed.
  - [ ] Settings → Spaces retains ordinary navigation for local and shared Spaces, displays the owning team/backend, and exposes appropriate Space settings.
  - [ ] Keep the effective team policy visible in the Space and reuse scoped Space overrides. Remove duplicate policy editing from Space settings once the Stage 3 team policy editor is available.
  - [ ] Confirm archive behavior for existing tasks and history: hide archived Spaces from normal navigation, retain historical data, and make restoration explicit. Do not delete collaboration data. No cross-team access or cross-backend moves.

**Read / files:** `apps/daemon/src/backend/{store,server}.ts`, `packages/protocol/src/backend.ts`, `apps/desktop/src/renderer/features/backends/{sharedSpaceDirectory.ts,SpaceBackendDialog.tsx,SharedPreferences.tsx}`, `apps/desktop/src/renderer/features/settings/projects/ProjectsPage.tsx` and existing Space navigation.

**Done when:** In a two-team fixture the admin can create, rename, archive and restore a shared Space, and the authorized member sees the correct list and settings. Existing local Spaces keep working.
**Verify:** Focused backend and desktop navigation/Space settings tests, isolated Electron.
**Commits:** None yet.

## Stage 5 — AI member profile administration

**Tasks:** `CLO-673`.

**Depends on:** Stage 1; can proceed independently of Stages 2–4 using existing Space settings.

- [ ] Complete
  - [ ] Reuse the `CLO-667` UI and data. Ensure shared AI profile writes are restricted to team administrators; local profiles remain editable by the local user.
  - [ ] Show the role and name in the member list and task picker with the existing distinct AI icon. Preserve historical assignees after archive. Keep instructions as profile data; assignment alone never starts work.
  - [ ] Confirm ordinary members can still assign eligible humans and AI members in Tasks and cannot change the AI profile policy.

**Read / files:** `apps/daemon/src/backend/tasks.ts`, `apps/desktop/src/renderer/features/settings/projects/AiMembersSection.tsx`, `apps/desktop/src/renderer/features/tasks/taskAssignees.ts`, `packages/protocol/src/{backend,domain}.ts`.

**Done when:** Two members see the same AI profiles and task assignment, one with admin editing rights and one read-only for profile management. Archived profiles are historical only. Local behavior is unchanged.
**Verify:** Focused backend task and renderer settings/task picker tests.
**Commits:** None yet.

## Stage 6 — Integrated acceptance and onboarding guide

**Tasks:** `CLO-674`.

**Depends on:** Stages 1–5.

- [ ] Complete
  - [ ] Disposable backend and desktop exercise: bootstrap initial admin, configure a team, invite a second person, create and configure Space, add Marketing AI member, assign a task, change membership and verify access disappears.
  - [ ] Check multiple teams/backends, same names, local-only installation, role boundaries, offline/error states, and visual layout. Do not use real credentials or user data. Report platform coverage separately.
  - [ ] Document a short self-hosted onboarding flow in the existing server guide. Record verified behavior and any unsupported operations.

**Read / files:** previous stage tests and `apps/daemon/server/README.md`. Add only focused fixtures or harness coverage where existing suites cannot demonstrate the integrated result.

**Done when:** The team setup can be demonstrated in the desktop after initial server bootstrap, with independent identity and access boundaries. The existing solo local UX needs no extra setup.
**Verify:** Focused integrated fixtures, desktop typecheck, daemon typecheck, scoped lint, visual Electron review.
**Commits:** None yet.
