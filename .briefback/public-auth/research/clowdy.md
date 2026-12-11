# Clowdy authentication reference

Paths are relative to the Clowdy repository.

## Existing behavior

- `apps/daemon/src/backend/auth.ts` (`BackendAuth`) handles CLI setup/recovery links, username/password login, sessions, credential revocation and Desktop authorizations. Passwords use Bun Argon2id. Current login names are limited to 3–64 characters from the existing username alphabet. Password length is 12–256. Browser sessions are origin-bound, use an HttpOnly cookie plus a separate browser proof, and expire in 7 days. Desktop credentials are independently revocable.
- `apps/daemon/src/backend/authSchema.ts` creates account passwords, setup links, sessions, Desktop authorizations, credential lifecycle and rate-limit records. `store.ts` manages private database copies and schema migration; current schema 14. Existing user IDs and memberships must survive migration.
- `apps/daemon/src/backend/authHttp.ts` is the dedicated browser endpoint boundary. It validates origin/host, handles session and CSRF proofs and bounded request bodies, and shares a rate limiter across listeners. Desktop start/poll/cancel are native calls while approval requires an authenticated browser. New public auth endpoints should use the established browser security contract.
- `apps/daemon/src/backend/invitations.ts` implements explicit Organization invitations and transactional membership acceptance/new account registration; preserve separate invitations for access to existing organizations.
- `apps/daemon/src/backend/store.ts` has administrator-only CreateUser/CreateTeam operations that provision accounts and Organizations. Public registration needs an explicit service boundary that provisions only the registering user's own account and allowed initial membership.
- `apps/daemon/src/backend/web.ts` serves a bounded static build, exact paths, and strict CSP. `main.ts` starts the configured web listener. Provider sign-in must not require broadening script/style/connect policies or accepting unrelated redirects.

## Existing web page

- `apps/web/src/App.tsx` renders account setup/recovery, ordinary login, invitation routing, Desktop typed-code consent, and authenticated administration.
- `apps/web/src/AuthCard.tsx` and `AuthCard.module.css` are the shared centered auth card; `InvitationAccept.tsx` uses the same shell. Refactor auth presentation separately from administration rather than copying Reforma's entire frontend.
- `apps/web/src/auth.ts` reads setup and invitation fragments then clears them from the URL; Desktop authorization is represented by the desktop/state query parameters. It submits same-origin requests with the origin-scoped browser proof and, when required, CSRF. Existing proof handling is specific to login; new successful auth flows need the same session contract and explicit Desktop consent continuation.
- `apps/daemon/test/{backend-auth,backend-invitations,backend-web}.test.ts` and `apps/web/src/{App,InvitationAccept,auth}.test.tsx` are the corresponding existing checks. Note `auth.test.ts` is TypeScript without JSX.
- `apps/daemon/server/README.md` describes no public registration at present, individual setup/recovery links, invitations and Desktop sign-in. Update that documentation and the feature overview when the new flows ship.

## Constraints

Public self-registration changes account provisioning, not Organization access or machine enrollment. Keep legacy usernames, admin-issued setup/recovery and machine credentials intact. Introduce durable verified email and provider identity records through an explicit migration. Require external provider configuration and mail delivery when those methods are enabled. Keep the local Desktop backend private. The existing Docker test backend uses direct TLS internally and nginx at clowdy.localtest.me externally, so use the configured public origin for external mail links and callbacks rather than guessing from incoming requests. Actual configuration and provider flows were not run.
