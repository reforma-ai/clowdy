# Stage 5 verification

Production revision: `e6327dd730dee4a40c73b7767a4e5764c6a6e19c` on
`kachurun/shared-space-web-administration`, based on `f3b9ff227`.
Canonical plan updates belong to the integrating parent.

## Behavior and extension contract

Organization administrators create backend-only Spaces without local folders and
rename, archive or restore them by stable ID within the original Organization.
No move operation exists. Browser routes extend the existing authenticated
`/auth` cookie, proof, Origin and CSRF boundary:

- POST `spaces`: `{teamId,name}`
- POST `spaces/update`: `{teamId,spaceId,name?,archived?}`
- GET `space-settings?spaceId=ID`: existing resolved settings
- POST `space-settings`: existing revisioned Space document plus `spaceId`
- GET/POST `preferences`: existing revisioned personal backend settings

Browser directory includes authorized archived Spaces. Native directory and
backend-only desktop navigation exclude them. Local folder entries remain local.
Archive blocks new shared edits and dispatch, while retaining readable history,
validated existing worker completion tails, claim settlement and cancellation.
Existing private chat, machine and Organization permissions still apply.
Restoration retains IDs, history, settings, profiles and access scope.

Space navigation extends `adminRoute(organization,page,space)` with
`page=space&space=ID`; Organization and Space IDs remain query parameters at the
web root. Stage 6 can extend the Space page with its AI editor. This stage adds
no AI editor or new execution capability. Space settings reuse the existing
policy editor and storage; effective policy precedence remains Organization,
Space, account, default. Schema 13 adds `spaces.archivedAt`; upgrades from
populated v9–v12 preserve records and make private recoverable backups.

## Checks

All final checks below exited 0:

- `bun test apps/daemon/test/backend-browser-admin.test.ts apps/daemon/test/backend-upgrade.test.ts apps/daemon/test/backend.test.ts apps/daemon/test/backend-settings.test.ts apps/daemon/test/backend-tasks.test.ts apps/daemon/test/backend-chats.test.ts apps/daemon/test/backend-machines.test.ts apps/daemon/test/backend-github.test.ts apps/daemon/test/backend-space-archive.test.ts --timeout 20000`: 59 tests, 528 assertions on production revision
- `bun run --cwd apps/web test`: 27 tests
- `bun run --cwd apps/desktop test src/renderer/features/backends/sharedSpaceDirectory.test.ts src/renderer/stores/sharedSpaceNavigation.test.ts`: 2 tests, including archive/restore and stale selection refusal
- `bun run --cwd apps/daemon typecheck`, `bun run --cwd packages/protocol typecheck`, `bun run --cwd apps/web typecheck`, `bun run --cwd apps/desktop typecheck`
- Scoped `bunx biome check` covering all changed code and web source: 34 files
- `bun run --cwd apps/web build`: production assets, existing large JavaScript chunk warning (893 kB)
- `bunx vite build` in `apps/desktop`: renderer built, CSS at-rule/PostCSS and bundler warnings; no Electron launch or packaging
- `git diff --check`
- `bun /tmp/clowdy-stage5-browser/downgrade.ts`: baseline v12 Store constructor refused a populated v13 database; current constructor reopened its preserved Space. Uses old source under the current Bun runtime, not a packaged old binary

Independent review fixed serialized folder creation, authorization ordering,
stale web callbacks and resolved settings refresh. Reviewer ran focused
browser/chat/archive, upgrade/machines/GitHub, desktop navigation and web checks.
The dedicated archive fixture was needed to test queued dispatch and completion
history together; existing lifecycle/browser fixtures cover the remaining flows.

## Browser evidence

On production revision, installed Chrome 158 headless through Playwright loaded
the production web assets from a restarted disposable backend at loopback port
5295. Only temporary synthetic accounts, Organizations and SQLite data were used.
`node /tmp/clowdy-stage5-browser/check.mjs` and `member.mjs` exited 0.
Observed admin sign-in, create in Second Organization, rename, Space override
save, archive, restore with stable URL/ID; member read-only Space controls and
personal preference save. No page JavaScript errors in the lifecycle flow.
Screenshots cover archive at 1440 and 390 CSS pixels, light and dark, without
horizontal overflow. Inspected desktop light and narrow dark images.
Artifacts and harness remain under `/tmp/clowdy-stage5-browser/`; they are
throwaway evidence, not production dependencies. The temporary backend was stopped
and its data removed after verification.

Initial checks failed due to absent generated icons, then passed after
`bun run --cwd packages/icons build`. Intermediate desktop types failed before
the protocol field/import landed; final types passed. A first direct Vite command
used unsupported `--root` (exit 1); the corrected package-directory build passed.
The first browser script waited for an incorrect save label and was terminated;
the corrected script passed twice. These were harness/setup failures.

Not checked: packaged migration/rollback, separate-process migration races,
packaged old binaries, TLS, native Electron visuals, Windows, other browser
engines, real credentials/providers or the full suite. No running Clowdy app or
actual user data was used. Native shared editors remain available.
