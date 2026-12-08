# Stage 6 backend and browser verification

Baseline `4be298a5a`, uncommitted changes in the shared T7XV799F worktree.
Parent owns desktop changes, canonical plan, integration, independent review and
commits. This slice changes only browser authentication routing, protocol browser
contracts, web profile administration, related tests and this evidence file.

## Behavior

GET `/auth/ai-members?spaceId=ID` and POST `/auth/ai-members` with
`{spaceId,profile}` use BackendTasks directly. The existing native endpoint uses
the same service. There is no new storage, migration or execution capability.
Organization administrators manage profiles; exact-Space members read and assign.
The existing service blocks writes in archived Spaces, rejects new assignments
to archived profiles and retains old assignments. Profile IDs survive edits,
archive and restore. Browser writes retain session, origin proof and CSRF checks.
The profile route accepts at most 100,000 JSON bytes so the existing 16,000
character instructions limit works with Unicode; other auth routes retain their
4,096 byte limit. Schema validation remains centralized.

The existing Space page shows the shared profile list and name, role and
instructions editor, including archive and restore. Members can inspect disabled
fields. Archived Spaces expose read-only profiles. Requests show loading/pending
states; failed writes close and lock the editor until access is refreshed.
Request generations discard stale reads and save results after context changes.

## Commands and observed results

All final checks exited 0:

- `bun test apps/daemon/test/backend-browser-admin.test.ts apps/daemon/test/backend-tasks.test.ts apps/daemon/test/backend-auth.test.ts --timeout 20000`: 27 tests, 263 assertions
- `bun run --cwd apps/web test`: 30 tests across seven files
- `bun run --cwd apps/daemon typecheck`
- `bun run --cwd packages/protocol typecheck`
- `bun run --cwd apps/web typecheck`
- `bunx biome check apps/daemon/src/backend/authHttp.ts apps/daemon/test/backend-browser-admin.test.ts packages/protocol/src/backend.ts apps/web/src/administration/AiProfiles.tsx apps/web/src/administration/AiProfiles.test.tsx apps/web/src/administration/Spaces.tsx apps/web/src/administration/Spaces.test.tsx`: seven files
- `bun run --cwd apps/web build`: production assets built; existing large chunk warning, approximately 897 kB JavaScript
- `git diff --check`
- `node /tmp/clowdy-stage6-browser/check.mjs`: synthetic browser flow passed

The new backend case extends the closest browser admin suite because the profile
HTTP boundary was absent there. It covers maximum-length instructions, CSRF,
member write denial, foreign Space read denial, shared native storage, member
assignment, archived profile assignment denial, retained history, restore,
archived Space write denial, stale administrator role and membership removal.
The new web component suite uses the existing Spaces test harness for distinct
profile edit/archive, read-only inspection and refused-save recovery behavior.
Tests were added after implementation; no test-first red/green claim is made.

Intermediate backend runs exited 1 because the new test used `client` instead of
`credential`, then attempted to demote the only administrator. Corrected the
fixture with a second administrator; production authority checks were correct.

## Disposable browser

Installed Google Chrome headless via the existing temporary Playwright fixture,
production assets served on loopback port 5296 by startBackend, temporary SQLite
store and synthetic admin/member accounts only. Observed browser sign-in,
profile create, rename, archive and restore; another signed-in member inspected
instructions with disabled fields and no save action. No JavaScript page errors.
No horizontal overflow at 1440 and 390 CSS pixels. Inspected the narrow screenshot.
Harness and screenshots remain outside the repository under
`/tmp/clowdy-stage6-browser/`. The fixture was stopped and its data removed.

Initial browser attempts exited 1: mobile overflow from the shared hover plate
retaining its desktop width after resize, a directory read before sign-in
settled, and an incorrect Sign out selector. The profile list now clips its
hover plate within the list bounds. After rebuilding and restarting the asset
server the corrected flow passed. A redundant harness run waiting for an
incorrect account button selector was terminated; the final script waits for
the signed-in member identity instead.

## Gaps

Parent integration and independent review remain. No native Electron visuals,
real accounts/data/providers, running Clowdy app, packaged backend, TLS, Windows,
other browser engines, physical mobile device or full suite was exercised.
No dark-theme screenshot was taken. Concurrent profile edits retain the existing
service's last-write behavior; no revision contract was introduced. The shared
list hover measurement on resize remains a component-level follow-up; this
page contains its visual overflow without editing shared components.
