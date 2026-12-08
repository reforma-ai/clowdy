# Desktop browser sign-in checks

Stage 2 desktop consumer of `auth-contract.md`, CLO-678, together with the backend,
protocol and web changes the lifecycle pass needed. The desktop signs in to a
self-hosted backend through the system browser, shows a verification code that the
person types on the consent page, keeps every credential in Electron main and saves
it only in the existing keychain-protected `BackendSecrets` files.

## Correction

The first version of this file said sign-out only forgot the credential on this
computer, because the backend had no route for a desktop to revoke its own
credential. That is no longer true. `POST /v1/session/revoke` now exists, sign-out
revokes on the backend before it forgets locally, and a credential that is replaced
or refused is revoked too. The confirmation dialog no longer says the credential
stays valid.

## Revision and scope

Base: `df73fef62` on `kachurun/backend-account-and-browser-sign-in`, uncommitted.
The parent's initial `POST /v1/session/revoke`, `BackendAuth.revokeToken` and
revoking `signOut` were already in the tree; this pass tested and extended them.

Changed by this work (all uncommitted):

- Backend `apps/daemon/src/backend/`:
  - `authSchema.ts`: `desktop_authorizations` gains `code` (digest) and `attempts`
  - `auth.ts`: `start` returns `verificationCode`. `authorize` takes the typed code,
    compares digests in constant time, counts wrong codes and deletes the
    transaction at the fifth. Refusals after an authenticated session throw
    `conflict` (409)
  - `authHttp.ts`: passes `code` through
- Backend tests: `apps/daemon/test/backend-auth.test.ts`, with three new tests:
  - the code, its digest storage and the five-attempt cap
  - self-revoke for client, other client, admin, worker, Origin and no bearer
  - 409 refusals that keep the browser session
- `packages/protocol/src/backend.ts`: `verificationCode` on start, `code` on
  authorize, the self-revoke route documented in its right place
- Web `apps/web/src/`:
  - `App.tsx`: the consent card has a `Verification code` input, and
    "Authorize desktop" is disabled until it holds text. A 409 shows "Wrong code
    or expired request. Check the code in Clowdy" and keeps the session. The
    login `pattern` is `LOGIN_PATTERN` (`[a-zA-Z0-9._\-]+`)
  - `auth.ts`: the proof is dropped only when `GET /auth/session` answers 401.
    `AuthError` takes an optional message
  - `App.test.tsx`: code entry, the wrong-code path, and the pattern under the `v` flag
- Desktop `apps/desktop/src/`:
  - `main/backends/signIn.ts`: requires a well-formed `verificationCode` from start
    (an older backend is refused before the browser opens) and reports it through
    `onPending`. `revokeOwnCredential` sorts outcomes into revoked, gone (401) or
    failed. A completed credential that fails the backend, state or principal
    checks is revoked before the error is raised
  - `main/backends/service.ts`:
    - `pendingSignIn` and `onSignInChange` carry `{connectionId,url,verificationCode,expiresAt}`
    - `signOut` revokes and then forgets
    - saving revokes a refused or unsaved new credential, and the replaced one once the new one is saved
  - `shared/backends.ts`, `main/backends/ipc.ts`, `preload/index.ts`,
    `main/index.ts`: the `pendingSignIn` channel and the
    `desktop:backends-sign-in-changed` broadcast, sent only to trusted app windows
  - `renderer/features/backends/`: `SignInWaiting.tsx` and `useSignInPending.ts`
    (new) show "Type this code in your browser: XXXX-XXXX" in the Add backend
    dialog and on the row being signed in again. The earlier sign-in, cancel and
    sign-out UI is unchanged apart from that
  - Tests and fixtures: `main/backends/signIn.test.ts`, `ipc.test.ts`,
    `renderer/features/backends/BackendsPage.test.tsx`, `testing.tsx`,
    `fixtureBackends.ts`

Not touched: `apps/daemon/src/backend/web.ts` and the CSP, which the parent is
investigating; the browser worker's `apps/daemon/test/zz-browser-lifecycle-*`
fixture and driver; the plan; tasks.

## How the desktop binds the contract

- The renderer sends a name, the origin and an optional CA, or a saved connection
  id. Main validates the origin (https, or http on loopback, origin only). The page
  receives the verification code and the origin of the waiting sign-in, and never
  the poll secret, the state or a credential.
- Start must echo the state and give a well-formed id, poll secret, code and
  backend id. A saved connection must get its own backend id, and a new one must
  not get this computer's local backend id. These checks run before the browser
  opens, and any failure cancels the transaction.
- A completion must match the backend id and state, and carry a client principal
  of that backend. The credential is confirmed with `GET /v1/identity` before
  saving.
- Cancel and completion race safely. When a poll in flight already returned the
  credential, the sign-in completes and saves it, and `cancelSignIn` resolves
  false. Otherwise the backend is told to cancel, and the call resolves true.
- Credential lifecycle:
  - Sign-out sends the credential to `/v1/session/revoke`. 200 or 401 forgets it
    locally.
  - When the backend is offline, refuses otherwise, or answers 5xx, sign-out
    rejects with "Couldn't sign out on the backend. Try again when it answers" and
    keeps the credential.
  - A credential the keychain can no longer unlock cannot be sent, so it is only
    forgotten, and that is logged.
  - A new credential is revoked when the desktop refuses it, or cannot save it
    because the keychain is locked or the connection file fails. In that case the
    old credential file is put back, so the user can sign in again.
  - The replaced credential is revoked only after the new one is saved. When the
    backend cannot confirm that, it is logged, and the credential expires on its
    own.
- Machine enrollment is never touched by sign-in or sign-out.

## Commands

From the repository root unless noted. All exit 0.

- `bun test apps/daemon/test/backend-auth.test.ts apps/daemon/test/backend-upgrade.test.ts apps/daemon/test/backend.test.ts apps/daemon/server/roles.test.ts --timeout 20000`: 61 tests
- `bun run --cwd apps/daemon typecheck`, `bun run --cwd packages/protocol typecheck`
- In `apps/web`: `bun run test` (12 tests) and `bun run typecheck`
- In `apps/desktop`: `bunx vitest run src/renderer/features/backends src/main/backends src/main/ipc.test.ts` (247 tests) and `bun run typecheck`
- `bunx biome check` on the changed backend, protocol, web and desktop files (18 desktop files, 44 others): no findings
- `git diff --check`
- Disposable smoke from `apps/daemon`: `bun /tmp/clowdy-desktop-auth-smoke/smoke.ts`
  (outside the repository, removed afterwards), 17 checks. It ran the real
  uncommitted backend with a synthetic store and account, and drove the desktop
  `BackendService` against it, with fetch standing in for the browser:
  - a wrong code answered 409, and the browser session still answered 200
  - the typed code (lowercase) authorized the sign-in
  - the desktop received a code matching the format, and the opened URL held no code
  - the pending code cleared after completion
  - the saved credential authenticated as a client
  - signing in again saved a new credential and revoked the old one on the backend
  - cancel left no pending transaction and kept the saved credential
  - sign-out revoked the credential on the backend, and nothing was sent afterwards

Mutation checks, each restored afterwards:

- Allowing six code attempts failed the cap test.
- Letting admin credentials self-revoke failed the self-revoke test.
- Skipping the revocation of the replaced credential failed 2 desktop tests.
- Ignoring a failed sign-out revocation failed 3 desktop tests.

The other tests were written after the code.

## Gaps

- The Chrome smoke the parent ran is not rerun here. The browser worker owns the
  `zz` driver, which needs to type the code into the `Verification code` input
  before pressing "Authorize desktop", and to expect 409 for refused consent.
- The CSP blocking an inline style (hash `sha256-38RhXrc7…`) is with the parent and
  not addressed here.
- A credential the desktop could not revoke (backend offline while replacing or
  refusing one, or a keychain that cannot unlock it) stays valid until it expires
  (90 days) or is revoked from the web pages. Revoking replaced credentials is not
  retried later.
- A signed-out connection that is still enrolled as a machine cannot revoke the
  machine on Remove, so Remove leaves `revocationPending` until the user signs in
  again. This is the existing behavior for a missing credential.
- Not run: a hidden Electron lifecycle smoke (IPC, preload and `shell.openExternal`
  in a real window), real TLS with a pinned CA, Windows, the screenshot harness,
  the full suite, real data and any external host.
