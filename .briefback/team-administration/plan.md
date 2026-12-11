# Backend web administration and sign-in

> Keep this plan current during implementation. Check a stage only after its acceptance criteria, review and commit. Record the tested revision and remaining gaps.

**Goal:** Open a Clowdy backend in a browser to administer accounts, organizations and Spaces, and sign in to the same backend from the desktop. The same web application ships with a self-hosted backend and can later serve the hosted product.

**Approach:** Extend the existing collaboration identity and policy services. Ship a browser administration application as part of the backend package. Keep the native app focused on day-to-day work, application preferences and machine-local settings; connect to the appropriate backend's web pages for shared administration.

**Tasks:** `CLO-670` (parent `CLO-177`).

## Organization model and access

One backend hosts zero or more Organizations. A human account is an identity on that backend, not an Organization account. The same account can belong to multiple Organizations and signs in once per backend. A future Clowdy Cloud account can therefore access Reforma and Storybook without signing in again, while a separately hosted backend still has its own account authority.

Each Organization contains Spaces, human memberships, shared policy and permitted integrations. The current internal `teams`, `memberships` and `spaces.teamId` storage already represents the Organization boundary. Keep existing rows and stable IDs; use Organization in product terminology and the public domain model. Do not introduce another Team hierarchy or reset data merely to rename a concept.

**MVP access model:**

- An Organization administrator manages membership and has access to its Spaces. An ordinary member has either **All Spaces** (including new Spaces) or **Selected Spaces** (explicit grants). A selected member cannot discover or read other Spaces. No separate guest role is needed to provide restricted access at MVP.
- An invitation specifies an Organization, role and permitted Space scope. An existing account accepts it as that account; membership in another Organization is independent. An account can remain signed in after leaving one Organization. Removing its access to one Space or Organization must not remove data or access elsewhere.
- Organization membership is a prerequisite for Space access. The Space access check applies to directory listings, task and history reads/writes, comments, settings, AI profile lists, assignment eligibility and existing integration authorization. Existing machine and GitHub permissions are additional restrictions; they cannot implicitly grant a human access to an Organization or Space. Revocation applies to existing operations and clears stale client data; no new execution operation is introduced.
- A human or AI assignee must be eligible for that exact Space. AI profiles remain local to their Space, not log-in accounts. Historical authorship and assignees are retained when access changes.
- Scope settings remain separate: account preferences, Organization policy, Space overrides, and device-local preferences. Local solo use retains its automatic Personal Organization and ordinary Spaces without additional account setup.
- The desktop can show authorized Spaces grouped by Organization and backend as needed. Choosing another Organization or Space is navigation, not reauthentication, machine switching or a new backend connection. The web admin opens the matching Organization and Space.

**Linear reference:** [Workspaces](https://linear.app/docs/workspaces) describe multiple independent workspaces per account; [Members and roles](https://linear.app/docs/members-roles) and [Invite members](https://linear.app/docs/invite-members) describe membership roles and invitations to selected teams. [Private teams](https://linear.app/docs/private-teams) and [Teams](https://linear.app/docs/teams) distinguish public and restricted team access. Linear workspace maps to Clowdy Organization; Linear team is closest to Clowdy Space. Use the account/membership distinction, but start with the smaller All/Selected Space model rather than copying Linear's additional team hierarchy or full permission matrix. Linear [login methods](https://linear.app/docs/login-methods) separate authentication from workspace switching and offer Google, email link/code and passkeys; choose a self-hosted MVP login independently of Organization membership and do not require hosted mail infrastructure.


## Review checkpoints

Claude Opus 5.5 reviewed the initial web administration plan and the revised multi-Organization model. The second review confirmed the account/membership/Space distinction and the All/Selected Spaces proposal. It identified an unsafe downgrade if scope is added without a schema version change, inconsistent membership checks, a dependency cycle between invitations and sign-in, and unnecessary MVP desktop cutover work. The plan below incorporates those findings. The user approved the reviewed MVP on December 8, 2026.

**Decisions:**

1. **Sign-in:** Use an individual login and password, with administrator-issued one-time setup, invitation and recovery links. No mandatory email infrastructure.
2. **Organization creation:** Server CLI provisions Organizations and invites the first administrator for self-hosted MVP. Defer server-wide web administration and web Organization creation to the cloud product.
3. **Space and AI profile administration:** Only Organization administrators can create shared Spaces and manage shared AI profiles. Local Personal administrator behavior stays intact.
4. **Database upgrade:** Preserve populated databases with a versioned v9-to-v10 upgrade and a recoverable backup. Reject older binaries that cannot enforce the new scope; existing memberships retain All Spaces.

**MVP default:** retain existing native shared editors and add web Manage links. Keep the default local backend free of a required web site or human sign-in. Review any later desktop cutover separately.

## Product layout

| Surface | Settings |
| --- | --- |
| Desktop application | Appearance, shortcuts, notifications, other application preferences |
| Desktop machine | Providers, local permissions, folders and paths, existing machine connection management |
| Desktop Space | Day-to-day Space navigation, local folders and worktree settings, selected backend, Manage Space link |
| Backend web | Human account, personal backend preferences, organizations, members, invitations and organization policies |
| Space web | Shared Space name and lifecycle, Space policy overrides and AI member profiles |

The web frontend is a single product surface, served by a configured collaboration backend independently of a running desktop. For self-hosted installations the user's own backend address leads to it. The future hosted backend will use the same UI with its hosted address. There is no separate admin deployment required for MVP.

### Account and backend selection

- Browser sign-in belongs to the selected backend. A desktop Sign in action opens the system browser; successful sign-in returns the user to the app. The same account can use the browser independently. This is a human authentication flow, separate from the daemon's machine enrollment.
- Organization and Space access are separate from account authentication. Names are display labels, not identities.
- Preserve initial self-hosted human administrator provisioning on the server. MVP is invitation-only; use the backend's own sign-in without a mandatory external identity provider or email delivery service. Use the confirmed password and one-time link model. Public sign-up, SSO and cloud billing are later work.
- Server CLI authority provisions Organizations and their initial administrators in the MVP. Organization administrators manage their own Organization only. A separate human server-wide administrator role is deferred unless the provisioning decision changes. Ordinary members see their permitted organizations and Spaces; organization and Space mutations are authorized by the backend.
- Never export the server administrative credential to a browser or desktop renderer. Browser sessions and the desktop's protected account credential remain distinct from machine credentials. No credentials in navigation URLs or logs.
- A solo default local installation still starts and works without an account setup or browser login. Preserve its existing local AI profile and Space controls. Do not expose local data publicly or bypass authentication for an optional web session. Shared Spaces use the web admin for management, and their normal native task/chat experience remains unchanged.

### Shared administration

- Invitations are explicit, individual and revocable. Organization membership removal takes effect at the backend and preserves historical attribution.
- Shared AI member profiles retain their stable identity, name, role, instructions and archive controls (`CLO-667`). Organization administrators manage profiles; ordinary members may read and assign eligible profiles. No assignment starts an execution.
- Shared Space archive hides it from normal navigation, preserves historical collaboration records and permits explicit restoration. Existing local Space behavior is unaffected.
- Organization policy has one edit surface on the organization web page. Space overrides and individual preferences remain separate scopes. The app may show effective settings where useful.
- Machines remain independently managed. Machine management and new execution controls are outside this plan.
- Keep the visual language consistent with Clowdy: straightforward navigation, shared tokens and components where browser-compatible, compact cards and lists, short labels and ideally no more than two text lines per row.

## Out of scope

Production cloud hosting, public registration, billing, SSO, mobile or web chat execution, custom permission roles, cross-backend data transfer, changes to machine enrollment or execution routing, automatic AI task pickup (Software Factories), and new GitHub integration controls. Existing CLI remains for maintenance and first-time provisioning.

## Current implementation

- `apps/daemon/src/backend/store.ts` persists users, organizations, memberships and Spaces. Global provisioning is limited to the server administrator. Organization membership controls Space visibility; organization administrators can edit shared policies but cannot administer membership with an ordinary client.
- `apps/daemon/src/backend/admin.ts` and `apps/daemon/server/README.md` describe server provisioning. Current human authentication is a server-issued member credential. No browser sessions, invitation UI or hosted sign-in exist.
- `apps/daemon/src/backend/server.ts` currently rejects browser Origins. A new browser administration surface needs its own appropriately restricted session and request boundary. Preserve existing native API, worker and transport protections; do not globally relax Origin or host checks.
- `apps/desktop/src/renderer/features/backends/BackendsPage.tsx` manages backend connections. `sharedSpaceDirectory.ts` lists authorized Spaces and `SpaceBackendDialog.tsx` supports backend selection.
- `apps/desktop/src/renderer/features/backends/SharedPreferences.tsx` exposes scoped preferences and policies. `apps/desktop/src/renderer/features/settings/projects/AiMembersSection.tsx` manages AI profiles. Tasks already support human and AI assignees (`CLO-666`, `CLO-667`). These existing flows provide the model and UI reference; do not duplicate their storage.
- The repository currently has `apps/desktop` and `apps/daemon` but no web frontend. Start a small web administration feature/app, reuse browser-compatible design system parts and avoid Electron-only dependencies.

## Execution order

The independent package smoke can proceed first. The identity and Space access foundation shares one data upgrade and one backend contract. Sign-in foundations precede invitation acceptance; invitations precede the complete Organization screens. The web Space and AI profile pages then extend the same shell. Native Manage links come after the web destinations exist. Integrated acceptance runs last. The tracker dependencies reflect this order.

## Stage 0 — Web asset delivery smoke

**Tasks:** `CLO-680`.
**Depends on:** None.

- [x] Complete
  - [x] Build a harmless browser page using browser-compatible Clowdy components and styles.
  - [x] Include and serve the assets in a disposable packaged Linux backend, and document the supported browser access and certificate trust prerequisites. Default solo local installation does not require a web administration site.

**Read / files:** `packages/{components,styles,icons}`, backend package/build scripts and server documentation. Create a minimal web feature under `apps/`.
**Done when:** The packaged backend serves the page in a standalone browser without Electron or authenticated data.
**Verify:** Disposable Linux package/browser smoke.
**Commits:** `f09acf0b8` static web asset delivery, `1df3a86a7` docs correction, integrated at `0a2b4ee9a`.

**Checks:** Linux arm64 package on a disposable Ubuntu 24.04 host installed and upgraded twice; standalone Chrome on macOS rendered light/dark through an SSH tunnel and direct trusted HTTPS; an untrusted certificate was refused. The existing API and local desktop backend retained their guards. Independent Opus review findings were fixed. On integrated revision `0a2b4ee9a`, frozen install, 22 daemon package/backend/web tests, 22 desktop local backend tests, web typecheck and web production build all passed. Package/browser verification is from the source revision `f09acf0b8`; x64, other distributions, manual OS trust setup, Safari, Firefox, Windows/Linux browsers and the full suite were not checked.

## Stage 1 — Administrative identity, data upgrade and Space access

**Tasks:** `CLO-671`, `CLO-679`.
**Depends on:** None. Organization provisioning, Space permissions and database upgrade decisions are confirmed.

- [x] Complete
  - [x] Define backend accounts, Organization roles and memberships, initial administrator provisioning, account disablement and CLI recovery. Protect the final Organization administrator, including concurrent administrative changes. Keep server provisioning authority distinct.
  - [x] Preserve identities, existing Spaces, tasks and profiles while introducing versioned access scope. Migrate populated v9 data with a recoverable backup and reject incompatible old binaries. Existing members retain All Spaces by default. Verify upgrade, failure and downgrade behavior before relying on the new schema.
  - [x] Use one server-side authorization policy for Organization roles and Space visibility/eligibility; review all consumers of current membership checks, including task assignees, chat privacy, folders, settings, AI profiles and existing integration grants. Organization administrators do not acquire access to another user's private chats merely through their role.
  - [x] Restrict directory and eligible-assignee results to permitted Spaces; preserve historical attribution. Revocation takes effect for subsequent access, invalidates stale client listings and removes obsolete assignment eligibility and existing related grants/claims as applicable. Do not introduce new execution capabilities.
  - [x] Record administrative membership, role and scope changes for audit and apply the same rules to all clients.

**Read / files:** `apps/daemon/src/backend/{store,server,admin,tasks,settings,chats,machines,github}.ts`, `packages/protocol/src/backend.ts`, desktop `sharedSpaceDirectory.ts`, `taskSource.ts` and Space navigation. One writer for the schema and authorization contract.
**Done when:** A disposable populated v9 fixture preserves data through the confirmed upgrade, and two Organizations on one backend demonstrate independent roles and Space visibility, immediate revocation, private chat isolation, final-admin protection and no cross-Organization access or assignment. Selected Space access is not widened by older binaries or existing grants.
**Verify:** Focused backend and desktop scope/authorization tests, populated upgrade and compatibility tests, protocol and daemon typechecks.
**Commits:** `8b7f4883b` identity, Space access and schema upgrade; `9dbb16b69` scoped people directory; `ed4c3f0a2` review fixes; `d66360645` Organization audit scope. Integrated with Stage 0 at `f17ab0596`. `b82d98465` package recovery, `6e65f21fd` disposable upgrade fixture; integrated at `6a3a236c4`.

**Checks:** On `d66360645`, independent review passed after fixes; 101 backend tests, daemon/protocol/desktop typechecks, 45 focused desktop tests and scoped lint passed. The real v9 code from `35b159d19` populated a disposable database; v10 upgraded it, v9 refused it, and the backup restored v9 compatibility. On the integrated merge candidate (the tree committed as `f17ab0596`), all 16 backend test files ran separately with 104 passing, 45 desktop scope tests passed, daemon and protocol typechecks passed. On Ubuntu 24.04 arm64 disposable backend-only and dual-role hosts, packages built from `bb4bfabe0` (v9) and `b82d98465` (v10, without the separately verified web assets) preserved synthetic accounts, Organizations, Spaces and tasks, rejected incompatible downgrades, restored a failed migration and recovered the v9 database explicitly while preserving the newer copy. Both scenarios exited 0; the reusable fixture passed again. Integrated candidate `6a3a236c4`: 274 server tests passed, 1 platform-specific lock test skipped, daemon typecheck and shell syntax passed. The existing v9 installer predates automatic backend recovery; use the new package install command for upgrade. Separate OS-process migration races, HTTP connection closure on account disablement, and the desktop visually were not checked.

## Stage 2 — Browser authentication and desktop sign-in

**Tasks:** `CLO-678`.
**Depends on:** Stage 1 and the confirmed sign-in decision. Implement the account and session foundation before invitation acceptance; desktop sign-in uses that foundation without depending on invitation UI.

- [x] Complete
  - [x] Implement the confirmed invitation-only sign-in and recovery model with explicit initial administrator provisioning and account setup for existing token-only users.
  - [x] Implement browser sessions with a dedicated authenticated browser boundary, confidential credential storage, logout, expiry, individual session revocation, revoke-all and backend isolation. Resolve browser session scope for multiple backends on loopback hosts; include CSRF protection where applicable. Keep the session model and API architecture in one reviewed contract. Existing account credentials must respect disabled accounts and revocation. Record session lifecycle events. Do not broaden existing native or worker API exposure to browser origins.
  - [x] Preserve user-provided content as text, use a restrictive CSP, test origin/host isolation and denial of cross-backend or unauthorized administrative requests.
  - [x] Desktop launches the selected backend's sign-in in the system browser and returns to the app after the user completes sign-in. Bind the result to the intended backend, keep account credentials in existing protected storage and handle cancel/expiry cleanly.
  - [x] Preserve automatic solo local startup without user-visible sign-in, existing native authorization and independent machine enrollment. No production signup or hosted identity integration yet.

**Read / files:** `apps/daemon/src/backend/{server,store,main,admin}.ts`, `apps/desktop/src/main/backends/`, `apps/desktop/src/shared/backends.ts`, native external-link handling and protocol types. Add dedicated browser-auth code under the backend feature; keep Electron integration in main.

**Done when:** A disposable provisioned human can sign in to a backend through the browser, connect the desktop and sign out; invitation acceptance follows in Stage 3. Unauthenticated or other-backend sessions cannot read or change private data.
**Verify:** Focused browser-session and desktop sign-in lifecycle, denial and cancellation fixtures. Keep test accounts and credentials disposable.
**Commits:** `df73fef62` account/session/schema-11 foundation, `eb3fd1e58` CSP fix, `69a46ef09` desktop consent and credential lifecycle, `22f93a168` server guide and browser acceptance. Integrated at `217b1a12b`.

**Checks:** Independent backend/browser and desktop review passed after fixes. At `69a46ef09`, 64 focused backend/package tests, 12 web tests, 247 desktop tests, 92 disposable real-Chrome lifecycle checks and affected types/lint passed. Actual v10 source verified v10→v11 preservation, earlier-binary refusal and compatible backup recovery. Integrated candidate `217b1a12b` (macOS): the same 64 backend, 12 web and 247 desktop tests passed (exit 0); daemon and web typechecks passed. See `auth-contract.md`, `desktop-auth-review.md` and `browser-lifecycle-checks.md` for details. Real Electron protected storage, authenticated TLS, Windows, packaged schema-11 upgrade and OS-process migration races are not verified; carry the lifecycle checks into Stage 8.

## Stage 3 — People and invitations

**Tasks:** `CLO-672`.
**Depends on:** Stages 1 and 2. Invitation acceptance follows the authentication primitive; no concurrent writes to shared identity/session files.

- [x] Complete
  - [x] Organization admins list members, invite a person, change roles, revoke outstanding invitations and remove membership.
  - [x] Invitations establish individual account access and Organization membership with the selected role and Space scope. They expire and can be withdrawn. Existing accounts accept invitations into the intended Organization without exposing unrelated accounts. Record invitation and membership lifecycle changes. No public registration or shared login.
  - [x] Membership removal immediately removes organization access and assignment eligibility. Preserve historical attribution.

**Read / files:** `apps/daemon/src/backend/{store,server,admin}.ts`, `packages/protocol/src/backend.ts`; coordinate with the human authentication feature.

**Done when:** An invited account sees only its permitted organization data and removal denies subsequent access. Expired and revoked invitations cannot be accepted.
**Verify:** Focused backend membership/invitation fixtures with disposable accounts.
**Commits:** `d798b4e30` Organization member and invitation lifecycle, schema 12 and browser acceptance; integrated at `d097d87ef`.

**Checks:** Independent review fixed scoped account disclosure and expiry-audit atomicity. On `d798b4e30`, 74 backend tests, 17 web tests, affected types/lint and web build passed. Populated v9/v10/v11 fixtures verified retention and compatible backups. Integrated candidate `d097d87ef`: 74 backend tests, 17 web tests, daemon/web types all passed (exit 0). See `invitation-checks.md`. Real browser, native acceptance, packaged schema-12 migration and separate OS-process migration races remain for final verification.

## Stage 4 — Backend-hosted web administration and organization UI

**Tasks:** `CLO-675`.
**Depends on:** Stages 0, 1, 2 and 3. Fixture UI can start earlier.

- [x] Complete
  - [x] Build the administration shell with organization navigation, account identity and sign-in/out after Stage 0. Do not add an empty server settings page.
  - [x] Organization detail shows name, people, roles, invitations, All/Selected Space access and organization policy. Reuse settings semantics and browser-compatible design components. Only administrators see invitation management and administrative controls. Shared machine information is deferred.
  - [x] Users see their permitted Organizations; initial Organization creation follows the confirmed provisioning decision. Handle loading, unavailable state and changed membership without stale private data.
  - [x] Design for a browser first: responsive layout, existing design tokens. No separate desktop Organizations screen or dedicated machine page in the web MVP.

**Read / files:** Existing UI in `apps/desktop/src/renderer/features/backends/{BackendsPage.tsx,SharedPreferences.tsx}` and `packages/{components,styles,icons}`. Create a web app/feature under `apps/` and update backend static asset delivery and package build scripts; keep collaboration APIs in the backend.

**Done when:** An Organization administrator can manage people and policy in a standalone browser with no desktop running; members see appropriate read-only information. The same frontend build runs on an isolated self-hosted backend.
**Verify:** Browser component and integration tests, visual review at desktop/narrow sizes and both themes, package asset smoke.
**Commits:** `0adeea8ef` browser directory and policy APIs, `34aa4a8ff` Organization administration shell; integrated at `dd3ff4233`.

**Checks:** Independent review passed after fixes. At `34aa4a8ff`, 17 backend tests, 21 web tests, affected types/lint/build and disposable production-browser admin/member flows passed, including 1440/390 px and light/dark screenshots. Integrated candidate `dd3ff4233`: frozen install, 17 backend tests, 21 web tests, web typecheck and production build passed (exit 0). Main JS bundle is 887 kB minified; build reports a nonfatal chunk-size warning. See `web-shell-contract.md`. Packaged service, TLS, native desktop, clipboard OS delivery and full suite remain unverified.

## Stage 5 — Shared Space web administration

**Tasks:** `CLO-676`.
**Depends on:** Stages 1 and 4. Domain work can proceed independently.

- [x] Complete
  - [x] An Organization administrator creates a backend-only Space, renames, archives and restores it in the web interface. Organization association is explicit and stable; no local folder is needed.
  - [x] Shared Space web settings expose Space overrides and effective organization policy. Personal backend preferences live on the account page. Do not create a second policy store.
  - [x] Hide archived Spaces from ordinary desktop navigation while keeping historical records and restore controls under the same authorization rules. No cross-organization access or cross-backend moves.
  - [x] Keep the existing native Space folder and worktree behavior intact. Existing native shared editors remain available in MVP.

**Read / files:** `apps/daemon/src/backend/{store,server}.ts`, `packages/protocol/src/backend.ts`, `apps/desktop/src/renderer/features/backends/{sharedSpaceDirectory.ts,SpaceBackendDialog.tsx,SharedPreferences.tsx}` and existing Space navigation. New shared Space page belongs in the web administration app.

**Done when:** An administrator can create, rename, archive and restore a shared Space from its backend web page; members see the current authorized Space list in the desktop. Local Spaces still work.
**Verify:** Focused backend and browser/desktop navigation fixtures for two organizations/backends and historical state.
**Commits:** `e6327dd73` shared Space lifecycle, archived visibility and scoped preferences; `932707118` verification record; integrated at `b31fbf26e`.

**Checks:** Independent review passed after fixes. At `e6327dd73`, 59 backend tests, 27 web tests, 2 desktop navigation tests, affected types/lint/build and synthetic real-Chrome administration/member flows passed. The v12 source refused the populated v13 data; current source reopened it. Integrated candidate `b31fbf26e`: the same 59 backend, 27 web and 2 desktop tests plus daemon/web types passed (exit 0). See `stage5-checks.md` for archive semantics and evidence. Packaged migration and old binaries, TLS, native Electron visuals, Windows and OS-process races remain unverified.

## Stage 6 — Shared AI member web administration

**Tasks:** `CLO-673`.
**Depends on:** Stages 1 and 5; compose AI profiles into the existing Space web page.

- [x] Complete
  - [x] Reuse `CLO-667` profile model and stable IDs. The shared Space web page provides create, edit, archive/restore with name, role and instructions. The backend enforces organization-admin writes; local user keeps local profile editing.
  - [x] Members can read eligible profiles and assign tasks in the existing native Tasks UI. Profile changes refresh the picker and existing board/list labels. Archived profiles remain historical only.
  - [x] Preserve existing native shared profile editing under the same permissions. Assignment remains a data operation, with no automatic execution.

**Read / files:** `apps/daemon/src/backend/tasks.ts`, `apps/desktop/src/renderer/features/settings/projects/AiMembersSection.tsx`, `apps/desktop/src/renderer/features/tasks/taskAssignees.ts`, `packages/protocol/src/{backend,domain}.ts`; new web Space member section.

**Done when:** One admin updates a shared AI profile from the web, another member can assign it on the normal desktop task board but cannot edit profile management. Local profiles still work.
**Verify:** Focused backend task, browser settings and desktop picker tests.
**Commits:** `5f126995b` browser profile CRUD and native profile refresh; integrated at `b1ed54dbf`.

**Checks:** Independent review found no defects. At `5f126995b`, 27 backend, 30 web, 79 desktop tests, affected types/lint/build and disposable real-Chrome CRUD/member read checks passed. Integrated candidate `b1ed54dbf`: 27 backend, 30 web and 79 desktop tests plus daemon/web types passed (exit 0). See `stage6-browser-checks.md`, `stage6-desktop-checks.md` and `stage6-review.md`. Actual second-member desktop assignment and refresh, native Electron visuals, packaged/TLS and Windows remain for final acceptance.

## Stage 7 — Separate desktop settings from backend administration

**Tasks:** `CLO-677`.
**Depends on:** Stages 4–6 for web destinations; links and presentation can be developed independently against fixtures.

- [x] Complete
  - [x] Keep application preferences, machine-local settings, provider configuration, folder mapping and worktree settings in desktop. Backends Settings remains about connection status and selected account.
  - [x] Add Manage backend and Manage Space actions that open the exact backend's authenticated browser page using a verified, registered backend origin. Links identify the backend and Space without including account credentials.
  - [x] Preserve existing native shared editors, local solo settings, everyday task assignment, Space navigation and chats. Removing native editors is a separate product decision outside MVP.
  - [x] Make backend selection, offline/unavailable status and sign-in clear; do not route same-named Spaces to the wrong backend. No separate Organizations section in native Settings.

**Read / files:** `apps/desktop/src/renderer/features/backends/{BackendsPage.tsx,SharedPreferences.tsx,LinkedPreferences.tsx}`, `apps/desktop/src/renderer/features/settings/projects/{ProjectsPage,ProjectDetail,AiMembersSection}.tsx`, `apps/desktop/src/renderer/features/settings/SettingsWindow.tsx`, desktop main/bridge external URL handling.

**Done when:** The user can tell which settings belong to the current machine/application and open the correct backend/Space admin. A solo local installation needs no additional setup, and switching backends does not overwrite other settings.
**Verify:** Desktop settings/bridge tests, hidden Electron navigation review for same-named Spaces and unavailable backend.
**Commits:** `627e6a198` registered administration navigation; `8b224e5ca` web availability verification; integrated at `89bf04acb`; `73c5e5476` visual acceptance and renderer setup guidance integrated at `dca0e1410`.

**Checks:** Independently reviewed. Integrated candidate `89bf04acb`: seven focused desktop suites, 103 tests and desktop typecheck passed (exit 0). Opus reproduced the earlier shared Settings failure only when Vite starts from the repository root. From `apps/desktop` (as production and ordinary development builds already do), hidden Electron rendered same-named local/shared Spaces and opened exact Manage Space and Organization routes through the fixture bridge, with native editors intact. Inspected screenshots at representative widths and themes. On `bf84cb48f`, 103 focused tests and desktop typecheck passed (exit 0); documentation-only integration at `dca0e1410`. See `stage7-desktop-checks.md`. Actual OS browser delivery, TLS and Windows remain final acceptance gaps.

## Stage 8 — Integrated acceptance and self-hosted onboarding guide

**Tasks:** `CLO-674`.
**Depends on:** Stages 0–7.

- [x] Complete
  - [x] Disposable packaged Linux backend serves the admin web and sign-in independently of the desktop. Initialize an administrator, sign in, configure an Organization, invite another person, create a shared Space, adjust policy, add a Marketing AI member and assign a task in the desktop. Remove membership and verify access is denied.
  - [x] Verify browser and real Electron desktop sign-in/logout and protected credential storage, including authenticated TLS; account/session revocation, separate backends and multiple Organizations on the same backend, a single account in more than one Organization, same-named Spaces, All/Selected access and ordinary member/admin boundaries, the populated packaged schema-9/10/11/12-to-13 upgrades and refusal of incompatible older binaries, local-only startup, and offline/error states. Use synthetic accounts, no real credentials or data.
  - [x] After implementation and integration, obtain an independent Claude Opus interface review of the changed web and desktop screens: sign-in, setup/recovery, invitations, account, Organization, Space, policy, AI profiles and native Backends/Manage actions. Inspect representative widths and both themes, including empty/loading/error and restricted-access states. Check alignment, spacing, row heights, visual hierarchy, consistent controls and natural, concise product copy against the Clowdy design system and writing conventions. Fix in-scope findings, recheck and record any remaining exceptions. Verify packaged service assets and record platform coverage separately.
  - [x] Document a short self-hosted setup flow in the existing server guide. Distinguish initial provisioning, web administration and desktop sign-in. Record verified and unsupported behavior.

**Read / files:** Previous stage tests, backend package scripts, `apps/daemon/server/README.md`. Add focused integration coverage where existing suites do not demonstrate the outcome.

**Done when:** Organization administration and account sign-in work in an isolated backend package and its browser UI, desktop opens the right admin pages and ordinary Space work remains intact. The same web frontend can be used for the future hosted backend.
**Verify:** Disposable packaged integration fixture, focused browser and desktop tests, daemon/desktop/web typechecks, scoped lint, visual review.
**Commits:** `b4c1794b5` initial Opus interface fixes, `ce4a12da9` final compact navigation, readable profiles, shared wording and current-browser session label; `e6e628bae` package verification and onboarding; `833d0c0b4` final functional evidence, integrated at `b50daf6e7`.

**Checks:** Claude Opus independently reviewed all changed web and native administration surfaces in both themes, desktop and narrow layouts, and corrected alignment, control affordances, copy, overflow, labels, navigation and read-only states. Final visual pass inspected 73 disposable Chrome scenes plus hidden Electron settings; the reused invitation conflict scene is covered by a unit regression rather than a fresh screenshot. At `da46e9902` (final production code from `ce4a12da9`), installed Linux arm64 package 8.0.1 passed supported-schema migration (v9–v12 to v13), actual older backend binary refusal, failed-upgrade recovery and explicit rollback with post-upgrade data retained, independent browser administration, login/consent/current-session marking, authenticated TLS, membership and session revocation. Real Electron main service with protected storage and actual renderer using a disclosed fixture IPC wrapper passed member task assignment and profile label/picker refresh, exact Manage routes and logout. Private chat isolation passed against source using disposable workers. Package worker's 34 web, 15 backend, 103 desktop tests and three typechecks/scoped lint passed. On final integrated candidate `b50daf6e7` (macOS), independently ran all 20 backend test files separately: 128 tests passed; web 34 tests, daemon and protocol typechecks passed (all exit 0). No unrelated source edits or real data. Server guide has the short onboarding flow.

**Evidence and limits:** `stage8-interface-review.md`, `stage8-package-checks.md`, `stage8-recovery-checks.md`. Earlier worker evidence covers populated migrations and final package process results; package and screenshots were not rebuilt after this docs/test-only integration. Native OS browser delivery and full installed-shell/preload wiring, Windows, Linux x64/other distributions, Safari/Firefox, browser OS certificate trust setup, packaged-worker private-chat run, separate-process migration contention and full monorepo suite remain unverified. No disposable services remain. Session details other than current-browser marking are limited to expiry, invitation conflicts have a shared message, and invitation history remains visible. These are known coverage and MVP limits, not claims of a production cloud deployment.
