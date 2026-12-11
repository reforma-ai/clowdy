# Backend account authentication contract

Stage 2 backend foundation. Accounts belong to one backend. Existing user IDs,
Organization memberships and local automatic bootstrap remain unchanged.

## Browser boundary

The configured backend web surface enables `/auth/*`. Native `/v1/*` retains its
Origin rejection and bearer protocol. Browser auth never accepts native bearers.
All browser requests must use the backend's exact Host and Origin; GET requests
without Origin are permitted only with same-origin Fetch Metadata. JSON writes
require Origin and `Content-Type: application/json`. Session writes additionally
require `x-clowdy-csrf`, returned by GET `/auth/session`. No CORS headers are sent.
Cookies are HttpOnly, SameSite=Strict, Secure on HTTPS, scoped to `/auth/`, and
named with a digest of backend ID and exact origin (including port). Cookies are not
port scoped, so every backend on the same host receives the cookie of the others: the
cookie is only half of a session. Login also returns a random proof once; the web page
keeps it in origin storage (scheme, host and port) and sends `x-clowdy-proof` on every
`/auth` request; the backend stores only its digest and requires cookie and proof
together. A cookie that leaks across ports or is tossed by a sibling host authorizes
nothing. Duplicate same-name cookies are all tried (at most four). Limitation: script
running on the backend origin can read the proof; the restrictive CSP is the defence.
A same-host service can still delete or flood the cookie (denial of sign-in only).
Responses use no-store and no-referrer.

- POST `/auth/login`: `{login,password}` → session, `proof` (once) and cookie
- POST `/auth/setup`: `{token,login,password}` → `{ok:true}`; no automatic login
- GET `/auth/session`: `{backendId,userId,csrf,expiresAt}`
- POST `/auth/logout`: revoke current session, expire cookie
- GET `/auth/sessions`: own session metadata only: `{id,expiresAt,current}`, where `current` marks the
  session of the request (no device, address or creation time is kept)
- POST `/auth/revoke`: `{id}` revokes one browser session
- POST `/auth/revoke-all`: revokes every browser session and user credential
- GET `/auth/credentials`: own credential metadata, no bearer values
- POST `/auth/credential-revoke`: `{id}` revokes one user credential

CLI administrator POST `/v1/users/:id/setup` issues a 30 minute one-use token
for either initial setup or recovery, replacing previous links. The CLI prints
this token once; the consumer may place it in a scoped setup link fragment, remove
it from history immediately and submit it in JSON. No public registration or
invitation acceptance exists. Login is case insensitive ASCII `[a-z0-9._-]`,
3–64 characters; password is 12–256 characters. Denials do not identify accounts.
Passwords use Bun Argon2id. Recovery atomically consumes the link, replaces the
password, revokes browser sessions and member credentials, and cancels pending
desktop authorizations. Disabled accounts cannot authenticate or consume links.

## Desktop authorization

Native POST `/auth/desktop/start` has no Origin, requires protocol header `1`,
and sends `{state}` (32–128 random base64url characters). Returns
`{id,pollSecret,state,verificationCode,backendId,expiresAt}`. The verification
code is `XXXX-XXXX`, eight symbols from 32 letters and digits without 0, O, 1 and
I (40 bits); the backend stores only the digest of its normalized form. The
desktop shows the code next to its pending sign-in and opens the selected backend
web root with only `?desktop=<id>&state=<state>`. The poll secret, the code and
credentials never appear in navigation.

The browser displays backend/account, asks explicit consent and asks the person to
type the code (input labelled `Verification code`; case, spaces and dashes are
ignored). It POSTs `/auth/desktop/authorize` with `{id,state,consent:true,code}`
under session, proof and CSRF. A wrong or missing code counts against the
transaction, and the fifth wrong code deletes it. Because the browser session is
already authenticated at that point, every refusal of the transaction (missing,
expired, cancelled, already authorized, wrong code, `consent` not `true`) answers
409 `{error:'conflict'}`, never 401, so the page keeps its session and proof. A
disabled account still answers 401.

Native POST `/auth/desktop/poll` with `{id,pollSecret,state}` returns pending or
one newly issued client credential, once. POST `/auth/desktop/cancel` uses the
same proof. Transactions expire after five minutes. No callback URL is accepted;
the native consumer polls, verifies backendId/state and saves the credential in
protected storage. Machine enrollment is independent.

Native POST `/v1/session/revoke` (bearer, protocol header, no Origin, no body)
revokes the calling client credential and nothing else: 200 `{ok:true}`, then 401
for that credential. Other credentials of the same member are untouched;
administrator and worker credentials get 403, and a request with an Origin gets
403. The desktop uses it to sign out and to drop a credential it replaced or
refused.

## Storage and upgrade

Schema 11 adds password identities, one-use links, browser sessions, desktop
transactions and credential lifecycle metadata. Bearer and CSRF values are
stored only as SHA-256 digests. Sessions last seven days, new desktop user
credentials 90 days; legacy credentials retain their existing lifetime until
revoked. Every authentication checks current account disablement. Auth lifecycle
audit contains IDs and actions only. Migration backs up v10 before a transactional
upgrade; v9 upgrades through v10. Older binaries refuse v11. Installer rollback
must preserve the newer file and require explicit backup recovery as for v10.

Web consumers must render names and errors as text and retain the existing
restrictive CSP. No secrets belong in logs or URLs except scoped one-use setup
links. Throttling is persisted in fixed one minute buckets, reserved in a transaction before
password hashing, identically for known and unknown logins: 8 per normalized login
and 100 global for login; 60 per minute for `/auth/desktop/start` and at most 1000 pending
transactions. Over a limit the response is 429 `{error:'rate_limited'}` with no account
detail. Each reservation also purges expired buckets, browser sessions, setup links and
desktop transactions (indexed by expiry), so stored rows are bounded by the rates and
lifetimes. Audit rows are not purged. The v10→v11 upgrade gives existing credentials
random IDs.

## Backend verification handoff

Baseline: clean checkout at `bff4f4a0b16b9d9d731dd6ccb519db68ab3c3547`,
branch `kachurun/backend-account-and-browser-sign-in`. No commits, branch changes,
task status changes, canonical plan changes, dependencies, web or desktop edits.

Changed files:

- `apps/daemon/src/backend/auth.ts`, `authHttp.ts`, `authSchema.ts`: account service,
  browser/native authorization HTTP boundary and schema
- `apps/daemon/src/backend/store.ts`: schema 11 upgrade, credential metadata/expiry
- `apps/daemon/src/backend/server.ts`: auth routing only when web assets enabled,
  administrator setup-token issuance
- `apps/daemon/src/backend/admin.ts`: `account-setup` and `account-recover`
- `packages/protocol/src/backend.ts`: typed auth routes, payloads and audit actions
- `apps/daemon/test/backend-auth.test.ts`, `backend-upgrade.test.ts`: focused checks
- This contract

Final commands from the repository root:

- `bun test apps/daemon/test/backend-auth.test.ts apps/daemon/test/backend-upgrade.test.ts apps/daemon/test/backend.test.ts --timeout 20000`: exit 0, 15 tests, 102 assertions
- `bun test apps/daemon/test/backend-auth.test.ts apps/daemon/test/backend-upgrade.test.ts apps/daemon/server/roles.test.ts --timeout 20000`: exit 0, 50 tests at that intermediate revision, including installer rollback/recovery contract; installer code and tests unchanged
- `bun run --cwd apps/daemon typecheck`: exit 0
- `bun run --cwd packages/protocol typecheck`: exit 0
- `bunx biome check` on the nine changed TypeScript files: exit 0, no findings
- `git diff --check`: exit 0

Earlier checks exposed and resolved nullable-link type errors, an incorrect
credential-expiry SQL parameter list and the migration audit expectation. Initial
auth test failed on the absent auth module (harness/import failure, not a valid
behavioral red); later hostile tests were added after implementation, so a full
Briefback red/green mutation cycle was not demonstrated. Closest existing suites
were backend identity and migration tests; new auth HTTP/session seams had no
existing suite to extend.

Observed: synthetic token-only setup, link reuse denial, recovery revocation,
individual browser and credential revocation, revoke-all, account disablement,
expiry, desktop consent/proof/cancel/one-use completion, persisted login
throttling, input limits, browser Origin/CSRF/port-cookie isolation and unchanged
native Origin denial. Populated v9 and synthetic v10 fixtures preserve identity
and tasks with private backups; unsupported schema versions are refused.

Remaining verification belongs to parent Stage 2 integration/review: standalone
browser cookie behavior, native protected storage/return UX, real TLS and packaged
v10→v11 upgrade/recovery, a process running the actual old binary against v11,
separate-process migration races, and independent security review. Installer
fixtures currently model generic schema-change recovery using v9→v10; their
success is not a packaged v10→v11 smoke. No full suite, real account/database,
external host or running app was used. GET session refresh rotates its CSRF
proof, so consumers must refresh after another tab refreshes the session.

## Desktop lifecycle pass

Base `df73fef62`, uncommitted, on `kachurun/backend-account-and-browser-sign-in`.
It added the verification code (schema 11 is unreleased, so
`desktop_authorizations` gained `code` and `attempts` in place), the 409 answer for
refused consent, `POST /v1/session/revoke` tests, and the web consent field. On
the web side it also escaped the hyphen in the login `pattern`, which Chrome
compiles with the `v` flag and refused, and the page now drops its proof only when
`GET /auth/session` answers 401. Earlier text in this file and in
`desktop-auth-checks.md` saying that a desktop cannot revoke its own credential is
superseded. Checks are recorded in `desktop-auth-checks.md`.

## Stage 3 invitation extension

Stage 3 adds bearer invitations under the same `/auth` browser boundary. Links use
`#invite=TOKEN`: the page removes the fragment before rendering and keeps the
secret in memory. It never puts the token in origin storage or query parameters.
An invitation names an Organization, role and All or Selected Spaces. It names no
account or email. Possession permits the signed-in account to join, or permits
creation of one individual login/password account. Existing accounts sign in
once per backend and can join several Organizations with their stable user ID.
A pending invitation does not grant any data access by itself.

- POST `/auth/invitations/inspect` with `{token}` describes the Organization,
  role and Space scope, without account information
- POST `/auth/invitations/register` with `{token,name,login,password}` atomically
  creates the account/password identity and membership and consumes the link;
  the person then signs in normally
- POST `/auth/invitations/accept` with `{token}` requires session, proof and CSRF
  and consumes the link as that session's account
- GET `/auth/invitations?teamId=ORG` lists that Organization's invitations for
  its administrator, without token hashes or bearer values
- POST `/auth/invitations` with `{teamId,role,spaceAccess,spaceIds?,expiresIn?}`
  issues an invitation and returns its bearer token once; `expiresIn` is
  milliseconds, from one minute to seven days, default one day
- POST `/auth/invitations/revoke` with `{teamId,id}` withdraws a pending link
- GET `/auth/members?teamId=ORG` returns the Organization's members and scope
  for its administrator
- POST `/auth/members` with `{teamId,userId,membership}` updates an existing
  membership, or removes it when `membership` is `null`

All administrator writes require session, proof and CSRF and current Organization
administrator authority. A member cannot discover accounts outside their normal
Space access through these routes. Issuance validates every selected Space belongs
to the intended Organization. Admin invitations use All Spaces. Expired, revoked,
already consumed and existing-membership acceptance attempts fail without changing
account identity or membership. Accepting never silently replaces an existing
membership. Membership removal preserves the account, unrelated memberships and
historical records, and uses the established immediate access revocation service.

Schema 12 adds invitation storage. The v11 upgrade takes a private recoverable
backup before a transactional migration; v9/v10 follow their existing safe upgrade
chain first. Previous binaries reject schema 12. Never roll back by overwriting a
newer database: preserve it, stop the backend and explicitly restore a compatible
backup. Invitation issuance, acceptance, revocation, expiry and membership changes
are audited without invitation secrets or password material.

The minimal browser path provides acceptance and individual account creation.
Full Organization management pages remain Stage 4. Native `/v1` keeps its Origin,
bearer and protocol boundaries; invitation acceptance creates no execution operation.
