# Stage 2 auth review

CLO-678, 2026-12-08. Revision `bff4f4a0b` plus the uncommitted auth changes. Scope: backend
`auth.ts`, `authHttp.ts`, `authSchema.ts`, `store.ts`, `server.ts`, `admin.ts`, protocol additions, `apps/web`
and their focused tests. Desktop code was read but not edited.

## Defects fixed

1. **Cookies leak across ports (critical).** Cookies are not port scoped, so every backend on the same host
   received the session cookie, a reusable bearer; different cookie names only stopped accidental acceptance.
   Cookie tossing from a sibling host could also plant an attacker's session in the victim's browser.
   Fix: a session now needs the cookie and a random proof. Login returns the proof once in the body; the web
   page keeps it in `localStorage` (scoped to scheme, host and port) and sends `x-clowdy-proof` on every
   `/auth` request after login. Only its digest is stored. A leaked or tossed cookie alone authenticates
   nothing. Duplicate same-name cookies are all tried (at most four), so a tossed cookie cannot shadow the real one.
2. Legacy credential IDs created by the v10→v11 upgrade were the stored bearer digest; they are now random.

## Operational boundary that remains

- The proof sits in origin storage, so an XSS on the backend origin could read it (it could ride the cookie
  anyway). The restrictive CSP stays the defence.
- A same-host service can still delete or flood the cookie (denial of sign-in only).
- Nothing makes the loopback HTTP origin private from other local processes; that is true of any loopback service.

## Traced, no defect

Host/Origin equality and Fetch Metadata; Origin-less native endpoints need the protocol header (a cross-origin
browser cannot send it without preflight); CSRF header on session writes; 4 KiB streamed body cap; login
reservation before hashing and unknown accounts hashed too; setup and login re-check the row inside the
transaction (password race, disablement); setup link single use and replaced by a new one; recovery revokes
sessions, member credentials and pending authorizations; consent is a single `UPDATE ... userId IS NULL`;
expiry and cancel; v9→v10→v11 transactional with backups, a second process re-checks the version, v12 and
older binaries refuse v11.

## Second pass fixes

- `/auth/desktop/start` now reserves a persisted bucket (60 a minute) and checks the 1000 pending cap in the same
  immediate transaction as the insert; over either, 429.
- Throttled logins return 429 `{error:'rate_limited'}` (new `rate_limited` code in `store.ts`, status map in `server.ts`).
  Known and unknown logins are throttled identically; wrong passwords stay 401. The web page's 429 message is now reachable.
- Storage bounds: each reservation purges expired buckets, browser sessions, setup links and desktop transactions;
  expiry indexes added to the unreleased v11 schema. Rows are bounded by rates times lifetimes. Audit rows have no retention.
- Web copy: every sentence group already follows the AGENTS rule (single phrases without a period, periods only in
  two-sentence text); no change needed.
- `auth-contract.md` now states the cookie plus proof boundary, its limitation, rates and purge.

## Decisions still open

- Verification code (device-code phishing hardening). Proposed design: `start` returns a short code the desktop shows
  next to its pending state; the consent page asks the user to type it and sends it with `authorize`; the backend
  compares a digest. It adds a field to start, authorize and the desktop pending UI, so it waits until the desktop
  worker is done.
- A known login can be locked for a minute by anyone (8 attempts); inherent to a per-login limit.
- Session and credential lists show only an ID and expiry; `revoke` audits even when nothing matched.
- Credentials from `credential-reset` never expire.

## Checks (second pass)

HEAD `bff4f4a0b16b9d9d731dd6ccb519db68ab3c3547`, uncommitted. Content fingerprint of changed and new files under
`apps/daemon`, `apps/web`, `packages/protocol` (sha of `git ls-files -m -o --exclude-standard | xargs shasum | shasum`,
first 16): `c56dd08940a9b1e9`. Desktop files were not edited by this review.

- `bun test test/backend-auth.test.ts test/backend-upgrade.test.ts test/backend.test.ts server/roles.test.ts --timeout 30000` in `apps/daemon`: exit 0, 58 tests, 303 assertions (new 429 and purge test)
- `bun run test` in `apps/web`: exit 0, 10 tests
- `bun run typecheck` in `apps/daemon`, `apps/web`, `packages/protocol`: exit 0
- `bunx biome check apps/web apps/daemon/src/backend apps/daemon/test/backend-auth.test.ts packages/protocol/src`: exit 0
- `git diff --check`: exit 0

## Gaps

No real browser, TLS, packaged installer or old-binary run; no concurrent-process migration race run; desktop
consumers not reviewed here. The migration race, old binary and packaged installer runs remain parent work.
