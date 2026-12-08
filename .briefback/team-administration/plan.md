# Backend web administration and sign-in

> Keep this plan current during implementation. Check a stage only after its acceptance criteria, review and commit. Record the tested revision and remaining gaps.

**Goal:** Open a Clowdy backend in a browser to administer accounts, teams and Spaces, and sign in to the same backend from the desktop. The same web application ships with a self-hosted backend and can later serve the hosted product.

**Approach:** Extend the existing collaboration identity and policy services. Ship a browser administration application as part of the backend package. Keep the native app focused on day-to-day work, application preferences and machine-local settings; connect to the appropriate backend's web pages for shared administration.

**Tasks:** `CLO-670` (parent `CLO-177`).

## Review checkpoints

Independent Claude Opus 5.5 review of revision `84526a369` found that the direction is sound, but the human sign-in model must be settled before authentication or invitation implementation. The review also identified database upgrade, bootstrap recovery, browser boundary and package delivery gaps. The following changes are reflected below; this is a plan review, not authorization to implement.

**Pending product decisions:**

- Sign-in and account recovery: compare invite-only accounts with password, administrator-issued one-time sign-in, or passkeys. Choose a self-hosted workflow that does not require email infrastructure and works for repeat login without surprising the user.
- Confirm whether additional team creation must be in web MVP or can stay with explicit server provisioning. The latter avoids adding a separate browser-wide administrator role just for team creation.
- Confirm restricting existing shared Space creation and AI profile editing to team administrators. This changes current member permissions, not just presentation.
- Confirm the default local backend does not expose an admin website. Retain native local controls; shared administration opens the registered remote backend. Removing existing web-equivalent native controls requires parity and explicit confirmation.

## Product layout

| Surface | Settings |
| --- | --- |
| Desktop application | Appearance, shortcuts, notifications, other application preferences |
| Desktop machine | Providers, local permissions, folders and paths, existing machine connection management |
| Desktop Space | Day-to-day Space navigation, local folders and worktree settings, selected backend, Manage Space link |
| Backend web | Human account, personal backend preferences, teams, members, invitations and team policies |
| Space web | Shared Space name and lifecycle, Space policy overrides and AI member profiles |

The web frontend is a single product surface, served by a configured collaboration backend independently of a running desktop. For self-hosted installations the user's own backend address leads to it. The future hosted backend will use the same UI with its hosted address. There is no separate admin deployment required for MVP.

### Account and backend selection

- Browser sign-in belongs to the selected backend. A desktop Sign in action opens the system browser; successful sign-in returns the user to the app. The same account can use the browser independently. This is a human authentication flow, separate from the daemon's machine enrollment.
- A backend can host several teams. A Space belongs to one team on one backend. A human account can belong to multiple teams on that backend. Names are display labels, not identities.
- Preserve initial self-hosted human administrator provisioning on the server. MVP is invitation-only; use the backend's own sign-in without a mandatory external identity provider or email delivery service. Settle the exact sign-in and account recovery UX before implementing Stage 3. Public sign-up, SSO and cloud billing are later work.
- Keep explicitly provisioned backend administrator, team administrator and team member roles. Backend administrators create teams. Team administrators manage their own team only. Ordinary members see their permitted teams and Spaces; team and Space mutations are authorized by the backend.
- Never export the server administrative credential to a browser or desktop renderer. Browser sessions and the desktop's protected account credential remain distinct from machine credentials. No credentials in navigation URLs or logs.
- A solo default local installation still starts and works without an account setup or browser login. Preserve its existing local AI profile and Space controls. Do not expose local data publicly or bypass authentication for an optional web session. Shared Spaces use the web admin for management, and their normal native task/chat experience remains unchanged.

### Shared administration

- Invitations are explicit, individual and revocable. Team membership removal takes effect at the backend and preserves historical attribution.
- Shared AI member profiles retain their stable identity, name, role, instructions and archive controls (`CLO-667`). Team administrators manage profiles; ordinary members may read and assign eligible profiles. No assignment starts an execution.
- Shared Space archive hides it from normal navigation, preserves historical collaboration records and permits explicit restoration. Existing local Space behavior is unaffected.
- Team policy has one edit surface on the team web page. Space overrides and individual preferences remain separate scopes. The app may show effective settings where useful.
- Machines are independently managed. The web admin may display machines already shared with the team; do not add remote execution or general machine controls as part of this plan.
- Keep the visual language consistent with Clowdy: straightforward navigation, shared tokens and components where browser-compatible, compact cards and lists, short labels and ideally no more than two text lines per row.

## Out of scope

Production cloud hosting, public registration, billing, SSO, mobile or web chat execution, custom permission roles, cross-backend data transfer, changes to machine enrollment or execution routing, automatic AI task pickup (Software Factories), and new GitHub integration controls. Existing CLI remains for maintenance and first-time provisioning.

## Current implementation

- `apps/daemon/src/backend/store.ts` persists users, teams, memberships and Spaces. Global provisioning is limited to the server administrator. Team membership controls Space visibility; team administrators can edit shared policies but cannot administer membership with an ordinary client.
- `apps/daemon/src/backend/admin.ts` and `apps/daemon/server/README.md` describe server provisioning. Current human authentication is a server-issued member credential. No browser sessions, invitation UI or hosted sign-in exist.
- `apps/daemon/src/backend/server.ts` currently rejects browser Origins. A new browser administration surface needs its own appropriately restricted session and request boundary. Preserve existing native API, worker and transport protections; do not globally relax Origin or host checks.
- `apps/desktop/src/renderer/features/backends/BackendsPage.tsx` manages backend connections. `sharedSpaceDirectory.ts` lists authorized Spaces and `SpaceBackendDialog.tsx` supports backend selection.
- `apps/desktop/src/renderer/features/backends/SharedPreferences.tsx` exposes scoped preferences and policies. `apps/desktop/src/renderer/features/settings/projects/AiMembersSection.tsx` manages AI profiles. Tasks already support human and AI assignees (`CLO-666`, `CLO-667`). These existing flows provide the model and UI reference; do not duplicate their storage.
- The repository currently has `apps/desktop` and `apps/daemon` but no web frontend. Start a small web administration feature/app, reuse browser-compatible design system parts and avoid Electron-only dependencies.

## Execution order

Stage 1 defines the administrative identity and role contract. The initial browser asset/package smoke in Stage 4 is ready early and can proceed alongside Stage 1. Settle the sign-in contract in Stage 3 before Stage 2 implements invitation acceptance; use one writer for shared identity/session files. Stage 4 team screens can use fixtures against the agreed contract. Stages 5–6 extend the shared Space and AI profile services and compose into the web app. Stage 7 replaces duplicate shared admin surfaces only after web parity. Stage 8 integrates the completed slices. Tracker tasks remain independently actionable; the prerequisites here govern integration without workers waiting for tracker status changes.

## Stage 1 — Administrative identity and authorization

**Tasks:** `CLO-671`.
**Depends on:** None.

- [ ] Complete
  - [ ] Define human backend-admin entitlement and team-scoped roles using existing identities; separate server bootstrap and provisioning from human sessions.
  - [ ] Add team create/rename, role-aware directory reads and team membership metadata. Protect the final team administrator against accidental removal/demotion.
  - [ ] Enforce the role contract on the backend, with consistent access denial and no cross-team writes. Both native and web administration must use the same domain rules.
  - [ ] Preserve existing v9 databases with additive schema changes. Test opening a populated pre-change database and preserving existing identity, Space, tasks and profiles. A schema version bump or data reset is a separate decision.
  - [ ] Specify first human administrator provisioning, the existing default Local user/Personal records, account disablement and server-side recovery if all human administrators lose access. An administrator account and server CLI authority are distinct.

**Read / files:** `apps/daemon/src/backend/{store,server,admin}.ts`, `packages/protocol/src/backend.ts`, backend identity and settings tests. Extend the existing service rather than adding a second identity store.

**Done when:** Disposable two-team fixtures prove authorized management, denied cross-team changes and ordinary member writes, no machine administrative privileges, and usable bootstrap.
**Verify:** Focused daemon identity/authorization tests, protocol and daemon typechecks.
**Commits:** None yet.

## Stage 2 — People and invitations

**Tasks:** `CLO-672`.
**Depends on:** Stage 1 and the settled Stage 3 sign-in contract. Invitation acceptance follows the authentication primitive; no concurrent writes to shared identity/session files.

- [ ] Complete
  - [ ] Team admins list members, invite a person, change roles, revoke outstanding invitations and remove membership.
  - [ ] Invitations establish individual account access, expire and can be withdrawn. Existing accounts and repeated acceptance behave consistently. No public registration or shared login.
  - [ ] Membership removal immediately removes team access and assignment eligibility. Preserve historical attribution.

**Read / files:** `apps/daemon/src/backend/{store,server,admin}.ts`, `packages/protocol/src/backend.ts`; coordinate with the human authentication feature.

**Done when:** An invited account sees only its permitted team data and removal denies subsequent access. Expired and revoked invitations cannot be accepted.
**Verify:** Focused backend membership/invitation fixtures with disposable accounts.
**Commits:** None yet.

## Stage 3 — Browser authentication and desktop sign-in

**Tasks:** `CLO-678`.
**Depends on:** Stage 1's human principal contract; coordinate Stage 2 for invitations.

- [ ] Complete
  - [ ] Define a concise invitation-only sign-in and account recovery experience for self-hosted backend users; initial administrator provisioning remains explicit.
  - [ ] Implement browser sessions with a dedicated authenticated browser boundary, confidential credential storage, logout, expiry, individual session revocation, revoke-all and backend isolation. Resolve browser session scope for multiple backends on loopback hosts; include CSRF protection where applicable. Keep the session model and API architecture in one reviewed contract. Do not broaden existing native or worker API exposure to browser origins.
  - [ ] Preserve user-provided content as text, use a restrictive CSP, test origin/host isolation and denial of cross-backend or unauthorized administrative requests.
  - [ ] Desktop launches the selected backend's sign-in in the system browser and returns to the app after the user completes sign-in. Bind the result to the intended backend, keep account credentials in existing protected storage and handle cancel/expiry cleanly.
  - [ ] Preserve automatic solo local startup without user-visible sign-in, existing native authorization and independent machine enrollment. No production signup or hosted identity integration yet.

**Read / files:** `apps/daemon/src/backend/{server,store,main,admin}.ts`, `apps/desktop/src/main/backends/`, `apps/desktop/src/shared/backends.ts`, native external-link handling and protocol types. Add dedicated browser-auth code under the backend feature; keep Electron integration in main.

**Done when:** A disposable invited human can sign in to a backend through the browser, use authorized web administration, connect the desktop and sign out. Unauthenticated or other-backend sessions cannot read or change private data.
**Verify:** Focused browser-session and desktop sign-in lifecycle, denial and cancellation fixtures. Keep test accounts and credentials disposable.
**Commits:** None yet.

## Stage 4 — Backend-hosted web administration and team UI

**Tasks:** `CLO-675`.
**Depends on:** Stage 1's API contract and Stage 3's authenticated browser contract; Stage 2 provides invitation operations. Fixture UI can start earlier.

- [ ] Complete
  - [ ] **Early package smoke:** prove a minimal browser page can be built with browser-compatible Clowdy styling, served by a disposable backend and included in the Linux package. Establish whether the common backend artifact needs to include assets on default local installs. Do this before full team screens, using a harmless page and no authenticated data. Document supported browser access and certificate trust for self-hosted backends (browser trust is separate from desktop certificate pinning). No separate web server deployment.
  - [ ] Build the administration shell with team navigation, account identity and sign-in/out after the initial delivery check. Do not add an empty server settings page.
  - [ ] Team detail shows name, people, roles, invitations, Spaces and team policy. Reuse settings semantics and browser-compatible design components. Only administrators see invitation management and administrative controls. Shared machine information is deferred.
  - [ ] Team creation is available to a provisioned backend administrator; ordinary users see their permitted teams. Handle loading, offline/error and changed membership without stale private data.
  - [ ] Design for a browser first: responsive layout, existing design tokens. No separate desktop Teams screen or dedicated machine page in the web MVP.

**Read / files:** Existing UI in `apps/desktop/src/renderer/features/backends/{BackendsPage.tsx,SharedPreferences.tsx}` and `packages/{components,styles,icons}`. Create a web app/feature under `apps/` and update backend static asset delivery and package build scripts; keep collaboration APIs in the backend.

**Done when:** A team administrator can manage people and policy in a standalone browser with no desktop running; members see appropriate read-only information. The same frontend build runs on an isolated self-hosted backend.
**Verify:** Browser component and integration tests, visual review at desktop/narrow sizes and both themes, package asset smoke.
**Commits:** None yet.

## Stage 5 — Shared Space web administration

**Tasks:** `CLO-676`.
**Depends on:** Stage 1 for authorization, Stage 4 for web shell integration. Domain work can proceed independently.

- [ ] Complete
  - [ ] Subject to the reviewed permissions decision, team admin creates a backend-only Space, renames, archives and restores it in the web interface. Team association is explicit and stable; no local folder is needed.
  - [ ] Shared Space web settings expose Space overrides and effective team policy. Personal backend preferences live on the account page. Do not create a second policy store.
  - [ ] Hide archived Spaces from ordinary desktop navigation while keeping historical records and restore controls under the same authorization rules. No cross-team access or cross-backend moves.
  - [ ] Keep the existing native Space folder and worktree behavior intact. Stage 7 removes duplicated shared admin controls after parity.

**Read / files:** `apps/daemon/src/backend/{store,server}.ts`, `packages/protocol/src/backend.ts`, `apps/desktop/src/renderer/features/backends/{sharedSpaceDirectory.ts,SpaceBackendDialog.tsx,SharedPreferences.tsx}` and existing Space navigation. New shared Space page belongs in the web administration app.

**Done when:** An administrator can create, rename, archive and restore a shared Space from its backend web page; members see the current authorized Space list in the desktop. Local Spaces still work.
**Verify:** Focused backend and browser/desktop navigation fixtures for two teams/backends and historical state.
**Commits:** None yet.

## Stage 6 — Shared AI member web administration

**Tasks:** `CLO-673`.
**Depends on:** Stage 1 for roles and Stage 4 for web shell integration; domain work is independent of Stages 2–3 and 5.

- [ ] Complete
  - [ ] Reuse `CLO-667` profile model and stable IDs. The shared Space web page provides create, edit, archive/restore with name, role and instructions. Subject to the reviewed permissions decision, backend enforces team-admin writes; local user keeps local profile editing.
  - [ ] Members can read eligible profiles and assign tasks in the existing native Tasks UI. Profile changes refresh the picker and existing board/list labels. Archived profiles remain historical only.
  - [ ] Move shared profile management out of desktop after browser parity in Stage 7. Assignment remains a data operation, with no automatic execution.

**Read / files:** `apps/daemon/src/backend/tasks.ts`, `apps/desktop/src/renderer/features/settings/projects/AiMembersSection.tsx`, `apps/desktop/src/renderer/features/tasks/taskAssignees.ts`, `packages/protocol/src/{backend,domain}.ts`; new web Space member section.

**Done when:** One admin updates a shared AI profile from the web, another member can assign it on the normal desktop task board but cannot edit profile management. Local profiles still work.
**Verify:** Focused backend task, browser settings and desktop picker tests.
**Commits:** None yet.

## Stage 7 — Separate desktop settings from backend administration

**Tasks:** `CLO-677`.
**Depends on:** Stages 3–6 for integration parity; links and presentation can be developed independently against fixtures.

- [ ] Complete
  - [ ] Keep application preferences, machine-local settings, provider configuration, folder mapping and worktree settings in desktop. Backends Settings remains about connection status and selected account.
  - [ ] Add Manage backend and Manage Space actions that open the exact backend's authenticated browser page using a verified, registered backend origin. Links identify the backend and Space without including account credentials.
  - [ ] **Separate cutover:** after web parity and explicit confirmation, remove duplicate shared team, Space and AI-profile editing controls from desktop. Keep shared value summaries and web navigation. Preserve local solo settings and everyday task assignment, Space navigation and chats.
  - [ ] Make backend selection, offline/unavailable status and sign-in clear; do not route same-named Spaces to the wrong backend. No separate Teams section in native Settings.

**Read / files:** `apps/desktop/src/renderer/features/backends/{BackendsPage.tsx,SharedPreferences.tsx,LinkedPreferences.tsx}`, `apps/desktop/src/renderer/features/settings/projects/{ProjectsPage,ProjectDetail,AiMembersSection}.tsx`, `apps/desktop/src/renderer/features/settings/SettingsWindow.tsx`, desktop main/bridge external URL handling.

**Done when:** The user can tell which settings belong to the current machine/application and open the correct backend/Space admin. A solo local installation needs no additional setup, and switching backends does not overwrite other settings.
**Verify:** Desktop settings/bridge tests, hidden Electron navigation review for same-named Spaces and unavailable backend.
**Commits:** None yet.

## Stage 8 — Integrated acceptance and self-hosted onboarding guide

**Tasks:** `CLO-674`.
**Depends on:** Stages 1–7.

- [ ] Complete
  - [ ] Disposable packaged Linux backend serves the admin web and sign-in independently of the desktop. Initialize an administrator, sign in, configure a team, invite another person, create a shared Space, adjust policy, add a Marketing AI member and assign a task in the desktop. Remove membership and verify access is denied.
  - [ ] Verify browser and desktop sign-in/logout, account/session revocation, separate backends/teams with same names, ordinary member/admin boundaries, existing populated v9 upgrade, local-only startup, and offline/error states. Use synthetic accounts, no real credentials or data.
  - [ ] Visually review team and Space pages, authentication and native Manage links. Verify packaged service assets and record platform coverage separately.
  - [ ] Document a short self-hosted setup flow in the existing server guide. Distinguish initial provisioning, web administration and desktop sign-in. Record verified and unsupported behavior.

**Read / files:** Previous stage tests, backend package scripts, `apps/daemon/server/README.md`. Add focused integration coverage where existing suites do not demonstrate the outcome.

**Done when:** Team administration and account sign-in work in an isolated backend package and its browser UI, desktop opens the right admin pages and ordinary Space work remains intact. The same web frontend can be used for the future hosted backend.
**Verify:** Disposable packaged integration fixture, focused browser and desktop tests, daemon/desktop/web typechecks, scoped lint, visual review.
**Commits:** None yet.
