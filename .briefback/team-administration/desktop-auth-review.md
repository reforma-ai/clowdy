# Stage 2 desktop and integrated auth review (final record)

CLO-678, 2026-12-08. Independent review; the earlier failed desktop reviewer's file was not used as evidence.
HEAD `eb3fd1e583440a91aaada5b98a9232f8802f6510` plus uncommitted changes. Content fingerprint of changed and new
files under `apps` and `packages`, without `zz-` files (`git ls-files -m -o --exclude-standard apps packages | grep -v /zz- | xargs shasum | shasum`,
first 16): `ad3def415d46c459`. No production file was edited by this review.

## Result

Passed with no must-fix finding. Three should-fix items and the unverified limits are below.

## Read and traced

Backend `bff4f4a0b..HEAD` plus the working tree, then `signIn.ts`, `service.ts`, `client.ts`, `ipc.ts`, `preload`,
`main/index.ts`, `shared/backends.ts`, and the renderer dialog, row and waiting components.

- **Code:** 8 symbols from 32 (40 bits), stored as a digest, constant-time compare, five wrong codes delete the
  transaction, typed input normalized (case, dashes, spaces), malformed input counts as a wrong attempt, and a refusal
  after a valid session is 409 so the browser keeps its session. It is shown only by the desktop and typed in the
  browser, never in a URL.
- **Self-revoke:** `POST /v1/session/revoke` sits after bearer authentication and the Origin and protocol checks,
  accepts only a `client` principal (admin and worker get 403) and deletes the exact presented token's row for that
  user; lifecycle rows cascade.
- **Native boundary:** `/auth/desktop/*` calls carry no Origin and no bearer; the renderer's `request` path is `/v1`
  only (`/v1/pair` and `/v1/worker/connect` refused), so the page cannot reach `/auth`. The poll secret, state and
  credential stay in main; the page and the broadcast carry only code, origin and expiry, sent to trusted app windows.
- **State checks:** start must echo the state and give a well-formed id, secret, code and backend id; a saved
  connection must keep its backend id; the local backend id is refused; a completion must match backend id, state and
  client principal, and is confirmed with `/v1/identity` before saving. A credential issued but refused is revoked.
- **Browser:** `shell.openExternal` receives only an origin already validated (https, or loopback http) plus id and state.
- **Cancel race, storage failure:** a poll that already returned the credential wins; a failed keychain or connection
  save revokes the new credential and restores the old file; the replaced credential is revoked only after the new
  one is saved. Sign-out keeps the credential when the backend cannot answer.
- **Local solo:** sign-in and sign-out reject the local connection; machine enrollment is not touched.

## Findings

No must-fix. Should-fix, none blocks the smoke:

1. **Remove leaves the credential valid.** `remove()` forgets a browser-signed-in connection's credential locally
   but does not revoke it, so it stays valid up to 90 days with no local record (the web page can revoke it). The
   confirmation text says it is forgotten here. Fix: call `revokeOwnCredential` best effort in `remove`, or word the
   dialog to say Sign out first. Not repro-critical; behavior predates this work for pasted credentials.
2. **Sign-out is stuck for a permanently dead backend.** An unreachable backend keeps the credential and rejects;
   Remove is the way out. Acceptable, worth a hint in the error.
3. **Signing in again revokes the old credential of that connection,** including a pasted member credential another
   device may share. Intended for one credential per device; state it in the UI if shared credentials exist.

Minor: `revokeToken` audits even when nothing matched; a sign-in replaced by another can toast "cancelled" on the first
row; leaving Settings keeps a sign-in polling until it ends or expires; the code digest is brute-forceable offline only
from a leaked database within its five-minute life.

## Commands (repository root HEAD above; all exit 0)

- `bun test test/backend-auth.test.ts test/backend-upgrade.test.ts test/backend.test.ts test/backend-web.test.ts server/roles.test.ts --timeout 30000` in `apps/daemon`: 64 tests, 364 assertions
- `bun run test` in `apps/web`: 12 tests; `bun run typecheck` in `apps/daemon`, `apps/web`, `packages/protocol`, `apps/desktop`
- `bunx vitest run src/renderer/features/backends src/main/backends src/main/ipc.test.ts` in `apps/desktop`: 17 files, 247 tests
- `bunx biome check` on the 27 changed TypeScript files without `zz-` files; `git diff --check`

## Not verified

Real Electron window (IPC trust, preload, `openExternal`), real TLS with a pinned CA, Windows, a live browser with the
typed code (the browser verifier's), the migration race, packaged installer and old-binary runs, the full suite, and
any external host. The earlier tests were written with the code; I did not run mutation checks myself.
