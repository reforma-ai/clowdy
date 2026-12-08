# Stage 2 browser lifecycle checks (CLO-678) — FINAL run at 69a46ef09 (earlier interim notes below are superseded)

2026-12-08. Real Google Chrome 158 (headless, temp profile, driven over raw CDP). Not the in-app browser: its
pane was not visible (`browser` tool: "tab is not visible"; `clowdy computer js`: tab inventory unavailable).
Everything below marked OBSERVED is real Chrome behavior; HTTP lines are Bun fetch.

## FINAL run

Revision `69a46ef09cf42b707bbf11a0d5730948533478f9`, tracked tree clean. Fresh web build `bunx vite build --outDir <tmp>`
from `apps/web` (exit 0), fresh two-backend fixture, fresh Chrome 158 profile. `bun test/zz-browser-lifecycle-driver.ts`
(run from `apps/daemon`): **92 pass, 0 fail**, driver exit 0 (stdout SUMMARY). Hashes (sha256 prefix): auth.ts a8e083d7,
authHttp.ts b52ce704, authSchema.ts 08ca7ccab, store.ts e3b08666, server.ts 464069bf, protocol/backend.ts ea027652,
App.tsx 607cd9e0, auth.ts(web) db6af4c4, driver 82435f22, fixture 3a6794e8.

Observed in real Chrome on the final tree: zero CSP violations and no pattern parse errors on a/c (only expected
401/403/409/429 resource lines are filtered); verificationCode `XXXX-XXXX` returned by start; Verification code
input present and Authorize disabled until typed; no auto-consent; wrong code via the real form => 409, clear
message, UI session + proof + server session intact; correct code (lower case, space) => 200; poll completes once;
consent:false and missing code => 409; five wrong codes delete the transaction (correct code afterwards 409, poll
refused); four wrong then correct => 200; cancelled transaction => 409 with session/proof preserved (finding 1
fixed); native `/v1/session/revoke`: Origin 403, missing protocol header refused, 200, then 401, browser session
unaffected; revocation via UI kills exactly one live browser; logout, expiry, recovery (old sessions and credential
revoked, old password refused, link one-use), disable (signed out on reload), revoke-all via UI; throttle now shows
429 and the "Too many attempts" message. All earlier cookie/proof/two-backend/CSRF/Origin cases pass again.

Harness bugs found and fixed in my own files (not product findings): `GET /auth/session` rotates the CSRF, so my
own probing invalidated the page's CSRF (use `/auth/sessions` for probes); the fixture cannot disable the sole
administrator through the store guard, so it flips `disabledAt` directly; Network.getCookies needs the `/auth/` URL.
Product note: the CSRF rotation means a second tab calling `/auth/session` makes the first tab's next write 403
until it refreshes (documented in the contract; the page shows "Session changed" text).

Remaining gaps: TLS/Secure cookies, other browsers, in-app browser, native protected storage, packaged upgrade,
cross-origin POST (blocked by CSP before the server; the server Origin check is covered by HTTP cases).

## Superseded interim notes

## Revisions tested (moving target)

The tree changed while this ran (a verificationCode contract is being added by another worker; HEAD moved from
`bff4f4a0b` to `df73fef62`). Web build used source at these hashes (sha256 prefix), built with
`bunx vite build --outDir <tmp>` from `apps/web` (the repo's `apps/web/dist` was stale: older than `auth.ts`):
`auth.ts` b81c824d, `App.tsx` 72f83b2d, `main.tsx` 6ab82d23. Backend ran from source at the start of each run;
at the last read: `auth.ts` 66a029e6, `authHttp.ts` b52ce704, `authSchema.ts` 08ca7ccab, `store.ts` e3b08666,
`server.ts` 464069bf, `protocol/backend.ts` ea027652. Earlier runs used `auth.ts` a64a15ea, `authHttp.ts`
302b9038, `store.ts` c73fc478, `server.ts` dfc400b4. `verificationCode` was not in the web page and
was appearing in `auth.ts`. Treat all results as pre-verificationCode; the desktop section needs a rerun.

## Harness (disposable, owned by this check)

- `apps/daemon/test/zz-browser-lifecycle-fixture.ts <dist> <info>`: two synthetic backends (own mkdtemp stores,
  ephemeral loopback ports, same host 127.0.0.1) plus a loopback control server (issue setup link, disable,
  enable, expire sessions). Cleans its directories on SIGTERM.
- `apps/daemon/test/zz-browser-lifecycle-driver.ts <info>`: Chrome via CDP; real mouse clicks and
  `Input.insertText` into the real form; prints only statuses, never bearer/proof/cookie values.
- Rerun: build web to a temp dir, start fixture, run driver, then kill the fixture and delete the temp directories.
- Not touched: the running app, real data, external hosts, production files. No commits.

## Observed (real Chrome), passing

- Setup link `/#setup=<token>`: fragment removed from the URL by load; form rendered; native `minLength`
  validation blocked a short password (no POST); real submit => 200 `/auth/setup`; no cookie, no auto-login;
  "Password saved" notice. Reusing the link: 401 generic message.
- Login: wrong password 401 generic; case-insensitive login 200; session UI. Cookie: single, HttpOnly,
  SameSite=Strict, Path=/auth/, not Secure on http, absent from `document.cookie`; proof in origin localStorage.
  Responses `no-store`, `no-referrer`, no ACAO.
- Reload keeps the session; cookie without proof => signed out; proof restored => signed in.
- Two backends on 127.0.0.1 ports A/B: A's cookie IS sent to B's `/auth/` path (jar not port scoped), yet B
  answers 401 for A cookie alone, A cookie + A proof, and B cookie + A proof. A cookie value planted under B's
  cookie name with B's proof => 401 and restoring the real cookie => 200. B login uses a different cookie name and
  proof; A unaffected.
- CSRF: write without header 403, wrong header 403; `text/plain` 400. HTTP: foreign Origin 403, no Origin POST 403,
  GET without Fetch Metadata 403, native endpoint with Origin 403, without protocol header 403.
- Desktop (pre-verificationCode): start; consent card shown only for a signed-in session; 1.5 s after load poll
  still `pending` and no authorize request (no auto-consent); poll secret not in URL/text; `consent:false` denied;
  page "Cancel desktop request" is local only (transaction stays pending); explicit click => authorize 200; poll
  completes once, second poll refused; wrong poll secret refused; native cancel ok. A signed-out visitor sees
  login, not consent; after login in a fresh browser the consent card appears without auto-consent.
- Logout, expiry, recovery, disable, revoke-all and throttle sections ran in the earlier 56/68-pass runs
  (logout revokes server side and replay of old cookie+proof => 401; expiry and recovery sign out an existing
  session; recovery old password refused, new accepted, link single use; disabled account rejected; revoke-all via
  UI). The latest run was derailed by the moving backend (Authorize button absent, JSON parse error), so these
  were not re-confirmed on the final tree.

## Findings

1. **Stale desktop transaction signs a valid browser out (real bug, observed).** `authorize` on a cancelled/expired/
   unknown transaction calls `deny()` => 401. `auth()` in `apps/web/src/auth.ts` removes the stored proof on ANY
   401 and `App.run` sets `session` to null. Repro: signed in, `start` then native `cancel`, open
   `/?desktop=<id>&state=<state>`, click "Authorize desktop": page drops to the login form and the proof is
   deleted though the server session is still valid (observed: UI not signed in, proof empty). Fix: have the
   authorize denial return a non-401 (e.g. 404/409), or clear the proof only for session endpoints.
2. **CSP violation on every page load (observed).** Console: "Applying inline style violates ... style-src 'self'
   'sha256-w24weF4m...'" with required hash `sha256-38RhXrc7...` and a `securitypolicyviolation`
   (`style-src-elem`, inline). Styling, the Onest font and borders still applied, so one injected inline `<style>`
   is blocked; source not pinned down (candidate: a react-aria or component `<style>`). The backend CSP also has
   `form-action 'none'`, which is fine because the form uses `preventDefault`.
3. **Login `pattern` attribute is invalid (observed).** `pattern="[a-zA-Z0-9._-]+"` throws under Chrome's `v`
   flag ("Invalid character in character class"), so the pattern is ignored and logged as an error. Escape the
   hyphen (`[a-zA-Z0-9._\-]+`). Server validation still applies.
4. Throttle denials still returned 401 in earlier runs (reviewer is changing it); the web 429 message was not
   reachable then. Re-observe after the change.
5. Cross-origin POST from page B to backend A is blocked by B's own `connect-src 'self'` before it reaches the
   server, so it does not exercise the server's Origin check (HTTP Origin tests above do). Also means the
   browser CORS read test is satisfied by CSP, not by absence of ACAO alone (headers had none).

## Gaps

No post-verificationCode run; no TLS/Secure cookie; no native protected storage; no `/v1/session/revoke`; the
in-app browser was not used; Windows/Safari/Firefox not tested; the revocation-via-UI check did not complete
on the last run; the stale-401 finding was seen in the same run that broke later steps, so the later steps
(logout/expiry/recovery) must be rerun from a clean state after the web fix.

## Harness archive

The disposable 533-line driver and fixture were archived outside the repository at
`/Users/bionic/Clowdy/verification/CLO-678/browser-lifecycle-69a46ef09.tar.gz`
and removed from the source tree after the run. The archive contains only the two
source files, with their original repository-relative paths; no profile, database,
tokens or runtime info file. Extract it in a disposable checkout to repeat the
commands above. The hashes above identify the tested harness.
