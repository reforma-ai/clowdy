# Browser administration shell

Stage 4 extends the existing backend web build. Organization provisioning remains
server CLI only. The native editors remain available. Space lifecycle and AI
profile editors belong to later stages.

## Browser API

`GET /auth/directory` returns the current account, permitted Organizations and
permitted Spaces as `BackendBrowserDirectory`. It uses the same centralized
access checks as native clients. It does not list unrelated accounts.

`GET /auth/policy?teamId=ID` reads the Organization's existing Settings document.
`POST /auth/policy` accepts `{teamId, values, revision}` and writes through
`BackendSettingsService`, including its administrator checks and revision conflict
handling. Ordinary members may read their Organization policy. No parallel policy
store is introduced.

These routes retain the `/auth` session cookie, origin proof and same-origin
boundary. Writes also require CSRF. Native `/v1` and worker boundaries are
unchanged. The existing invitation and member routes remain administrator-only.

## Navigation

The shell uses root query navigation: `/?organization=ID&page=overview`, with
`people`, `policy` and `account` pages. `adminRoute` in
`apps/web/src/administration/Administration.tsx` produces these links. Serving
navigation from the web root retains the existing exact static asset allowlist.
Future Space and AI profile screens should extend this composition root and use
browser-only authenticated APIs; they must retain backend authorization rather
than infer access from the route.

## Stage 4 verification, December 8, 2026

Baseline `fe1f98cc4dfa03c8cb72c6a48c0f6b271405ec34`; backend slice
`0adeea8ef`. Web checks cover the final working changes committed alongside this
record. The canonical plan remains parent-owned.

- `bun test apps/daemon/test/backend-browser-admin.test.ts apps/daemon/test/backend-invitations.test.ts apps/daemon/test/backend-auth.test.ts --timeout 20000`: exit 0, 17 tests, 144 assertions; independently repeated by reviewer
- `bun run --cwd apps/daemon typecheck` and `bun run --cwd packages/protocol typecheck`: exit 0
- `bunx biome check apps/daemon/src/backend/authHttp.ts packages/protocol/src/backend.ts apps/daemon/test/backend-browser-admin.test.ts`: exit 0
- `bun run --cwd apps/web test`: exit 0, 21 tests across five files
- `bun run --cwd apps/web typecheck`: exit 0
- `bunx biome check apps/web/src apps/web/package.json`: exit 0, 18 files
- `bun run --cwd apps/web build`: exit 0; Vite warns about the 887 kB JavaScript chunk
- `./clowdy licenses`: exit 0; no credits file change
- `git diff --check`: exit 0

Independent review fixed account refresh races, StrictMode policy request races,
policy precedence/default copy and narrow navigation height. Component coverage
includes account identity mismatches, storage changes during pending session
reads, member navigation authority and confirmed membership removal.

Real browser: installed Google Chrome, headless through Playwright, with a
production web build served by `startBackend` on a disposable temporary SQLite
store at loopback port 5294. Synthetic administrator and member accounts only.
`node /tmp/clowdy-stage4-browser/check.mjs` and `flows.mjs` exited 0. Observed
password sign-in, authorized Organization/Space display, member Selected Space
update, invitation issuance/revocation, policy save, sign-out and member read-only
policy/navigation. Overview and policy screenshots covered 1440 and 390 CSS px,
light and dark, with no horizontal overflow. Inspected desktop people/policy and
narrow dark overview/policy screenshots. A narrow viewport screenshot after a
settled resize confirmed Save policy is reachable and only one shell exists.
The first scope automation attempt targeted the hidden checkbox input and timed
out; clicking its visible label succeeded. The initial unauthenticated session
request returns the expected 401; no JavaScript page errors were observed.

Temporary harness and images remain under `/tmp/clowdy-stage4-browser/`, outside
the repository. The backend data directory is deleted when its fixture stops.
Clowdy embedded browser inventory/action was unavailable, so no running app was
used. No real accounts, providers, external hosts, packaged Linux service, TLS,
physical mobile device, native desktop or full suite were exercised. Clipboard
OS delivery and removal from an already-open second browser session were not
visually checked; component/backend tests cover access removal and account races.
