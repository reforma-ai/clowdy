# Social sign-in contract (CLO-742, stage 3)

## Final browser contract (implemented)

This section is the contract the web pages build on. It supersedes the proposals in sections 5 and 6 below, which stay as the research record. Backend: `apps/daemon/src/backend/social.ts` (flows and account rules), `socialProviders.ts` (Google and GitHub clients), routes in `authHttp.ts`, types in `packages/protocol/src/backend.ts` (`BackendAuthCapabilities`, `BackendSocialProviderId`, `BackendSocialIntent`, `BackendSocialDesktopReturn`, `BackendSocialError`, `BackendAccountSignIn`, `BackendAuthRoutes`).

General rules are those of `email-contract.md`: same-origin `fetch`, JSON bodies up to 4 KB, exactly the listed fields (anything else is `400 invalid`), errors `{ error, message? }`, show `message` when present. **session** means the session cookie and `x-clowdy-proof`; session `POST`s also need `x-clowdy-csrf`.

### Discovery

`GET /auth/capabilities` gains two fields:

```json
{ "providers": ["google", "github"], "socialRegistration": true, "organizationCreation": true }
```

- `providers`: the configured providers, in this order, only at `publicOrigin` (empty elsewhere and when none is configured). Show a button per entry and nothing for an empty list.
- `socialRegistration`: `intent: "register"` works. Public signup with providers needs no mail, so `registration` (email) can be `false` while this is `true`.
- `organizationCreation` is now `true` for public signup by mail or by provider.

### Starting a round trip

`POST /auth/social/start` `{ "provider": "google" | "github", "intent": "sign-in" | "register" | "link", "desktop"?: { "id", "state" } }` → `{ "url": string }`, then `location.assign(url)` (a full-page navigation, not a popup).

- `sign-in`: an account already connected to that provider account. `register`: create an account from the provider's verified email; a provider account that is already connected just signs in. Use `sign-in` on the sign-in screen and `register` on the registration screen.
- `link` is **session**: needs the session and `x-clowdy-csrf` (`401` without a session, `403` without the CSRF token). It connects the provider account to the signed-in account.
- `desktop`: when the page was opened as `?desktop=<id>&state=<state>`, pass both; the provider round trip comes back to the same query. Not allowed with `link` (`400`). `id` is the Desktop UUID, `state` 32–128 base64url characters.
- `404` when the provider is not offered here or `register` is off; `400` for an unknown intent or a bad `desktop`; `429` when too many round trips are in flight.
- The response sets an `HttpOnly` cookie that binds the round trip to this browser for 10 minutes (`__Host-` with `Path=/` over https, `/auth/social/` on a development loopback). Starting another round trip in the same browser replaces it, so only the latest one finishes; the older one ends as `failed`.
- `429` also when one peer starts more than 30 round trips a minute.

### Coming back

The provider returns to `/auth/social/{provider}/callback`, which always answers `303` to `${publicOrigin}/`, keeping `?desktop=<id>&state=<state>` when the round trip carried it, with one of these fragments. Read it, then remove it with `history.replaceState` before any request, like `#register=`:

| Fragment | Meaning | Next step |
| --- | --- | --- |
| `#social=CODE` | Signed in or registered | `POST /auth/social/exchange` at once |
| `#social-linked=PROVIDER` | Provider connected to the signed-in account | Show the account page, reload `GET /auth/social/identities` |
| `#social-error=CODE&provider=PROVIDER` | Nothing happened | Show the message below |

`CODE` of `#social=` is base64url (43 characters, up to 128 accepted). `PROVIDER` is `google` or `github`.

Error codes (`BackendSocialError`) and suggested copy (Provider = Google or GitHub):

| Code | Copy |
| --- | --- |
| `expired` | This sign-in expired. Try again |
| `cancelled` | Sign-in with Provider was cancelled |
| `failed` | Couldn't sign in with Provider. Try again |
| `no_account` | No account is connected to this Provider account. Create an account or sign in another way |
| `email_taken` | An account already uses this email. Sign in to it, then connect Provider from your account |
| `email_unverified` | Your Provider account has no verified email |
| `registration_closed` | This server doesn't create new accounts |
| `denied` | This account is disabled |
| `identity_taken` | This Provider account is connected to another account |
| `already_linked` | Your account is already connected to another Provider account |
| `session_ended` | You were signed out. Sign in and try again |

### Exchange

`POST /auth/social/exchange` `{ "code" }` → the same body as `POST /auth/login` (`backendId`, `userId`, `csrf`, `proof`, `expiresAt`) and the session cookie. Store `proof` and `csrf` exactly as after a password sign-in. The code works once, for 60 seconds, only in the browser that started the round trip. `409` with `message` "This sign-in expired. Try again" otherwise (also for a disabled account or after sign-out everywhere); `400` for a malformed code. After it, continue as after a password sign-in: to the Desktop consent screen (typed code and consent, unchanged) when the page carries `?desktop=…&state=…`, else to the account page. Provider sign-in never approves a Desktop request.

### Account page (session)

- `GET /auth/social/identities` → `{ "password": boolean, "identities": [{ "provider", "email": string | null, "linkedAt": number, "lastUsedAt": number | null }] }`. `email` is what the provider reported last, for display only; the account's verified address stays `GET /auth/account` `email`.
- Connect: `POST /auth/social/start` with `intent: "link"` for each offered provider not yet in `identities`.
- `POST /auth/social/unlink` `{ "provider" }` → `{ "ok": true }`. `409` with `message` "Keep another way to sign in before you disconnect this account" when the account has no password and no other connected provider that this backend still offers; `404` when that provider is not connected; `400` for an unknown provider. Disable the button in the first case.
- An account registered with a provider has no password: `GET /auth/account` gives `login: null`. It can get one through email recovery (`POST /auth/recover`) when mail is configured. `POST /auth/email` (change address) needs the current password, so such an account cannot change its address yet.

### Account rules (as built)

- Accounts are never merged by email. A verified provider email that belongs to an account (`account_emails`, or an email login) refuses registration with `email_taken`; the owner signs in and connects the provider (`link`).
- Registration needs public signup and a verified provider email (Google `email_verified` true or `"true"`; GitHub primary and verified address from `/user/emails`, with the `user:email` scope granted). The new account gets that address as its verified email, no password and no Organization; it may create its own (`POST /auth/organizations`). Existing Organizations still need an invitation.
- Sign-in and link are by provider identity (Google `sub`, GitHub numeric `id`), not email. A provider email change is not synced into the verified address.
- One identity per provider per account; an identity belongs to one account.
- A link started by a session that ended (sign-out, sign-out everywhere, expiry) attaches nothing. Sign-out everywhere also ends unexchanged sign-ins.

### Configuration

| Variable | Meaning |
| --- | --- |
| `CLOWDY_BACKEND_GOOGLE_CLIENT_ID`, `CLOWDY_BACKEND_GOOGLE_CLIENT_SECRET_FILE` | Clowdy's own Google OAuth web client. Together or not at all. |
| `CLOWDY_BACKEND_GITHUB_CLIENT_ID`, `CLOWDY_BACKEND_GITHUB_CLIENT_SECRET_FILE` | Clowdy's own GitHub OAuth App (not the worker GitHub App). Together or not at all. |

- Secrets come only from the files; `CLOWDY_BACKEND_*_CLIENT_SECRET` in the environment refuses startup. An empty or malformed secret refuses startup.
- A provider needs `CLOWDY_BACKEND_PUBLIC_URL` and the web pages. `CLOWDY_BACKEND_PUBLIC_SIGNUP=1` needs mail or at least one provider.
- Callback URLs to register: `<publicOrigin>/auth/social/google/callback` and `<publicOrigin>/auth/social/github/callback`. The page and the callback must be reached at exactly `publicOrigin`.
- The local Desktop backend ignores all of these.

### Security notes

- State (hash stored, single use, 10 minutes), PKCE S256 on both providers, a nonce for Google, and the browser binder cookie (`SameSite=Lax`, `__Host-` over https so a sibling host cannot toss one) checked at the callback and at the exchange. A callback URL carried to another browser ends as `failed` and signs nobody in. An exchange from the wrong browser does not spend the code.
- Scopes: Google `openid email profile` (the name fills the new account's display name), GitHub `user:email`. Both use `prompt=select_account`.
- Refused provider sign-ins are audited as `account.login-denied` with `{ provider, reason }` only; links and unlinks as `account.identity-linked` and `account.identity-unlinked`.
- Google ID tokens are verified with `jose` against Google's JWKS: RS256, issuer, audience, `azp` when present, expiry (30 seconds tolerance) and nonce. Fixed provider endpoints, 10-second timeouts, no runtime discovery.
- Provider access tokens are used for the profile and email calls and dropped; no refresh tokens are stored. Client secrets are never logged or returned.
- The callback answers only a redirect, with `no-store`, `no-referrer` and no cookie. Callbacks count against the per-peer rate limit; exchanges against the per-code limit.

## Research record

Research for stage 3 of `.briefback/public-auth/plan.md`. Code and docs were read only: no source edits, no provider requests, no credentials, no commits. Stage 1 (verified email lifecycle) is in progress in another thread and owns `apps/daemon/src/backend/{auth,authSchema,store,publicAuthConfig,mail}.ts` and `apps/daemon/package.json` (`nodemailer` is added there, uncommitted). Stage 3 starts after it lands, and its schema migration takes the next version after stage 1's.

## 1. Decisions taken from the plan

- Google and GitHub only. Apple and ChatGPT stay out (Reforma-specific setup, not needed for a basic sign-in).
- Clowdy's own OAuth clients, one per provider, registered separately. Never Reforma's credentials.
- Unconfigured providers are hidden. A provider is enabled only when its client id and secret file are both set, and `CLOWDY_BACKEND_PUBLIC_URL` is set.
- Social sign-in never merges into an existing account automatically. Linking needs an authenticated session and an explicit, fresh provider round-trip started by that user.
- The Desktop consent step stays unchanged. Social sign-in only produces the browser session that the existing consent page already requires.

## 2. Provider facts (official docs, read 2026-12-10)

Sources:
- Google OpenID Connect: https://developers.google.com/identity/openid-connect/openid-connect
- Google web server flow: https://developers.google.com/identity/protocols/oauth2/web-server
- Google OAuth policies: https://developers.google.com/identity/protocols/oauth2/policies (page last modified 2026-08-05)
- GitHub authorizing OAuth apps: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
- GitHub OAuth scopes: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
- GitHub REST, user emails: https://docs.github.com/en/rest/users/emails

Google:
- Authorization endpoint `https://accounts.google.com/o/oauth2/v2/auth`; token endpoint `https://oauth2.googleapis.com/token` (HTTPS POST, form-encoded, `grant_type=authorization_code`, with `client_secret`). Discovery at `https://accounts.google.com/.well-known/openid-configuration` gives `jwks_uri` `https://www.googleapis.com/oauth2/v3/certs`.
- Scope must start with `openid`; `email` adds the `email` and `email_verified` claims. Use `openid email` (profile is not needed).
- `iss` is `https://accounts.google.com` or `accounts.google.com`. `aud` must be one of our client ids. Reject at or after `exp`. Verify the signature against the JWKS.
- `email_verified` is true only when the address is verified. The sample payload shows it as the string `"true"`, so accept a boolean or that string.
- `sub` is the stable key, unique and never reused. Do not use `email` as an identifier. `hd` is set only for Workspace accounts; it is not needed for sign-in.
- `state` is "strongly recommended" and must prevent CSRF. The reader found `nonce` marked required in the parameter table; send it and check it on return. The reader did not confirm PKCE in these two pages; the discovery document advertises `S256`. Confirm on the live page before coding, and use PKCE S256 anyway, as an extra measure.
- Redirect URI matching is exact (scheme, case, trailing slash). Web clients use HTTPS; `http://localhost` is allowed for testing. Register one callback URI per provider, built from the canonical public origin.
- Use a system browser, never an embedded web view, for the authorization request. Refresh tokens are not needed for sign-in.

GitHub:
- Authorize `GET https://github.com/login/oauth/authorize`; token exchange `POST https://github.com/login/oauth/access_token` (`client_id`, `client_secret`, `code`, `redirect_uri`, `code_verifier`). Use `Accept: application/json` to get JSON. The code expires after 10 minutes.
- PKCE is supported on github.com OAuth apps: `code_challenge` and `code_challenge_method=S256` go together, and the verifier is required at exchange. It is "strongly recommended", not required, and the client secret is still needed.
- `state` is strongly recommended; GitHub returns it, and a mismatch must abort.
- The user API is `GET https://api.github.com/user`, with the token in an `Authorization: Bearer` header. Emails come from `GET https://api.github.com/user/emails`, which requires the `user:email` scope and returns `email`, `primary`, `verified`, `visibility`.
- Use `user:email`, not `user`. Users can edit granted scopes, so check the `scope` field on the token response.
- Expiring user tokens: tokens do not expire by default, but from 2027-01-05 newly registered OAuth apps on github.com get only expiring tokens. The contract discards the access token after the profile and email calls, so refresh is not needed. Register the app with that rule in mind.
- Use an OAuth App for sign-in. This is separate from the GitHub App used for worker integration (`apps/daemon/src/backend/github.ts`); do not reuse its credentials.

Caveat: the GitHub `/user` response fields (`id`, `login`) were not read from the official REST page. Confirm them on `https://docs.github.com/en/rest/users/users` before coding.

## 3. Existing backend hooks (read in the worktree)

- `apps/daemon/src/backend/publicAuthConfig.ts`: `readBackendPublicAuth` reads `CLOWDY_BACKEND_PUBLIC_URL` (canonical origin, `canonicalOrigin`) and `CLOWDY_BACKEND_PUBLIC_SIGNUP`. It refuses partial configuration at startup, and the `_FILE` pattern (`CLOWDY_BACKEND_SMTP_PASSWORD_FILE`) already exists for secrets. Add provider settings in the same style. It currently requires mail delivery for public registration (`registration && !delivery`); see open decision 2.
- `apps/daemon/src/backend/authHttp.ts`: `BackendAuthHttp` owns the browser boundary. It rejects requests whose `Host` differs from the URL, cross-site `Sec-Fetch-Site`, and foreign `Origin`. Native desktop routes skip the browser checks by path regex. A provider callback is a cross-site top-level GET, so it needs its own branch (see section 5). It also has `no-store`, `no-referrer` and `nosniff` headers, and a shared `BackendAuthRateLimiter`.
- `apps/daemon/src/backend/auth.ts`: `BackendAuth.login` creates the browser session (7 days, origin-bound, cookie plus proof, CSRF token); `session(token, proof, origin)` checks origin and that the user is active; `start`, `authorize`, `poll` implement the desktop flow; `audit()` records events. Social sign-in should produce the session through the same `browser_sessions` insert, not a second session type.
- `apps/daemon/src/backend/authSchema.ts`: v15 adds `account_emails` (verified address, one per user), `email_links`, `organization_creators`. Stage 1 adds the verified email lifecycle; use `account_emails` as the verified-email source.
- `apps/daemon/src/backend/store.ts`: `SCHEMA_VERSION = 15`; `users` has `disabledAt`; migrations are versioned and refuse unknown versions. Stage 3 adds the next version.
- `apps/daemon/src/backend/web.ts`: strict CSP with `default-src 'none'`, `form-action 'none'`, `connect-src 'self'`. Social buttons must be plain links (GET navigation), not forms, and need no policy change.
- `apps/web/src/auth.ts` and `App.tsx`: the SPA already reads setup and invitation fragments and clears them from the URL. Use the same fragment pattern for the one-time handoff.
- Reforma (reference, read only): `apps/api/src/users/auth/social-sign-in.service.ts`, `oauth-state.ts`, `oauth-browser.ts`, `identities/`, and `providers/{google,github}/`. Reforma uses `jose ^6` and `google-auth-library`.

## 4. Dependencies

- Token verification: `jose` (6.x). It is already in `bun.lock` as a transitive dependency of `@modelcontextprotocol/sdk` (`jose@6.2.17`) and in `node_modules`, and Reforma uses it. Verify with `createRemoteJWKSet` and `jwtVerify`, passing `issuer`, `audience` and `clockTolerance: 0` or a small value. Adding it as a direct daemon dependency needs the owner's approval (open decision 1).
- Do not add `google-auth-library` (large, Google-specific, and not needed for one verified call). GitHub uses the platform `fetch`.
- State, PKCE and nonce: `node:crypto` (`randomBytes`, `createHash('sha256')`), like the existing `secret()` and `digest()` helpers.
- No OAuth framework (Passport, Arctic) is needed for two providers.

## 5. Flow contract

Canonical origin: every redirect URI, every link and every Desktop return is built from `publicOrigin` (the `CLOWDY_BACKEND_PUBLIC_URL` value). Never derive it from `Host` or `Origin`. The callback must reject a request unless its URL host is the one the public origin serves, so nginx and the internal TLS listener cannot disagree silently.

Routes (names suggested):
- `GET /auth/social/{google|github}/start?intent=<sign-in|register|link>&return=<account|desktop>` (same-origin navigation, browser checks apply). Creates a flow row, redirects to the provider with `state`, `nonce` (Google) and `code_challenge` (S256).
- `GET /auth/social/{google|github}/callback` (provider redirect, cross-site allowed, handled before the browser guards, validated by state only). Rejects an unknown or expired state, a provider `error` parameter, or a state consumed before. Exchanges the code, verifies identity, applies the account rules, creates a one-time exchange code, and redirects to `${publicOrigin}/#social=<code>` with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. No token or session is set on this response.
- `POST /auth/social/exchange` (same-origin, browser checks, CSRF not needed before a session exists). Body: the one-time code. Returns the same session material as `/auth/login`, so the SPA stores the proof and CSRF the existing way. The code is single use, expires within 60 seconds, and is bound to the origin.
- `GET /auth/providers` (or a field on the existing public capability response) lists only the enabled providers and whether public registration is on. No secrets, no client ids.

Desktop handoff: the Desktop start stores its `desktop_authorizations` id. The browser sign-in page carries the `return=desktop` context to the social start; the flow row keeps the Desktop authorization id, never the Desktop state. After the exchange, the SPA shows the existing typed-code consent for that authorization. Explicit consent stays in place; social sign-in never approves a Desktop request by itself. `return` accepts only the enumerated values, so there is no open redirect.

Account rules (provider identity `(provider, subject)`):
1. Known identity, active user: create a browser session for that user. Disabled user: refuse with the generic sign-in error.
2. Unknown identity, `intent=sign-in`: refuse with "No account is linked to this provider" (no account is created).
3. Unknown identity, `intent=register`, public registration on, provider email verified, and no account has that address in `account_emails`: create a user, its personal Organization (self-service path from stage 1), `account_emails` with `verifiedAt` from the provider, and the identity. Session created.
4. Unknown identity, `intent=register`, but the verified address already belongs to an account: do not link and do not create. Refuse with a message that says sign in with the password, then connect the provider from the account page. Do not reveal more than this.
5. `intent=link`: requires an authenticated browser session at start. On callback, the flow row must carry the same user id and the session must still be valid. Insert the identity for that user only; refuse if the identity already belongs to another user. Verified email is not required for linking, because the identity itself is the proof. The stored provider email is informational only and never replaces `account_emails`.
6. Unverified provider email on registration: refuse. On sign-in and link: allowed (identity-based).
7. Legacy username accounts and token/CLI accounts are unchanged. No social identity attaches to them without rule 5.
8. Provider email changes are not synced into `account_emails`.
9. Unlink is allowed only when another sign-in method remains (a password or another identity).

Identity persistence (proposed, migration after stage 1's version):
- `account_identities (provider TEXT CHECK(provider IN ('google','github')), subject TEXT, userId TEXT NOT NULL REFERENCES users(id), email TEXT, linkedAt INTEGER, lastUsedAt INTEGER, PRIMARY KEY(provider, subject), UNIQUE(provider, userId))`. The subject is Google's `sub` string or GitHub's numeric id as a string.
- `social_flows (hash TEXT PRIMARY KEY, provider, intent, userId NULL, desktopAuthorizationId NULL, returnTo, verifier, nonce NULL, createdAt, expiresAt)`: state is stored as a hash only; the verifier is short lived (10 minutes) and the row is deleted on use. Purge expired rows in the same way as `email_links`.
- Exchange codes live in `social_flows` with a purpose column, or a `social_exchanges` table with the same lifecycle. Store hashes only.
- Old and new accounts keep their IDs; the migration only adds tables.

Security:
- State: 32 random bytes, single use, 10-minute expiry, compared through its hash.
- PKCE S256 on both providers; nonce on Google; `iss`, `aud`, `exp`, signature and `email_verified` checked for Google. For GitHub, the `scope` must include `user:email` and the primary verified address must be present.
- Client secrets are read from secret files at startup and never logged, never returned, never in the capability response.
- Error messages are generic and do not show whether an email exists. Throttle `start` and `callback` through the shared `BackendAuthRateLimiter` and log only audit events, with no tokens and no codes.
- Tokens from the providers are discarded after use; no refresh tokens are stored.
- Fixed endpoints in code (no runtime discovery), so there is no outbound fetch to an attacker-chosen URL.
- Callback responses carry `no-store` and `no-referrer`, and redirect at once, so the query never reaches the page.

## 6. Configuration (proposed)

- `CLOWDY_BACKEND_GOOGLE_CLIENT_ID`, `CLOWDY_BACKEND_GOOGLE_CLIENT_SECRET_FILE`
- `CLOWDY_BACKEND_GITHUB_CLIENT_ID`, `CLOWDY_BACKEND_GITHUB_CLIENT_SECRET_FILE`
- Both values of a provider are required together. A partial pair, or a provider without `CLOWDY_BACKEND_PUBLIC_URL`, refuses startup, matching the existing rules.
- Redirect URIs to register at each provider: `<publicOrigin>/auth/social/google/callback` and `<publicOrigin>/auth/social/github/callback`. Local Docker fixture: `https://clowdy.localtest.me/...` through nginx, after confirming the origin the daemon sees.
- Client secrets must not go in the repository, the `.env` files in git, the logs or the chat.

## 7. Verification plan (for stage 3, not run now)

- Focused daemon tests with `bun test` (`apps/daemon/test/backend-social.test.ts`): injected `fetch` and a locally generated JWKS and key pair for Google; a fake GitHub token and user endpoint. No real provider requests. Cover: state reuse, expired state, wrong `aud`/`iss`/`nonce`, `email_verified` false, unverified GitHub email, verified email owned by another account (no merge), link to another user's identity (refused), disabled user, desktop handoff (authorization still requires consent), exchange code reuse.
- Web tests (`apps/web/src/*.test.tsx`): buttons appear only for enabled providers; the `#social=` fragment is cleared and exchanged once.
- Config tests for partial pairs and missing public origin.
- Browser checks against the Docker fixture only after the owner supplies disposable test credentials; real provider acceptance is outside this research.
- Offensive tests (forged callbacks, state fuzzing against a live provider) are excluded.

## 8. Open decisions for the owner

1. Approve `jose` as a direct daemon dependency (already in the lockfile transitively, Reforma-proven). Recommendation: yes.
2. Social registration without mail: the current rule refuses public registration without mail delivery. Recommendation: social-only registration needs `CLOWDY_BACKEND_PUBLIC_SIGNUP` and `CLOWDY_BACKEND_PUBLIC_URL`, not mail, so a backend can offer Google or GitHub without a mail service. Decide before stage 3 changes `readBackendPublicAuth`.
3. Linking UI: linking needs an account page where the signed-in user can connect or remove a provider. If the web app has no account page yet, ship the backend link endpoint and defer the button, or add a minimal one. Recommendation: backend endpoints now, button in stage 2's account surface if it exists.
4. Email from a provider that is not verified: refuse registration (recommended), or allow with a later confirmation step.
5. Register the GitHub OAuth App now or after review, knowing the 2027-01-05 expiring-token rule. Recommendation: register with its own name and callback; the contract discards tokens, so expiry does not matter.
6. Real provider acceptance needs Clowdy-owned Google and GitHub client credentials and a disposable test account. The owner provides them; they are not in this research.

## 9. Coverage and gaps

- Read: the plan, the research notes (index, Clowdy, Reforma), the backend and web files named above, and the official Google and GitHub pages through a read-only fetch. No provider endpoint was called.
- Not read: the GitHub REST users page (for `id`/`login`), Google's live parameter table (nonce, PKCE wording), and Reforma's social provider code in depth. Confirm them when stage 3 starts.
- Not checked: how the Docker nginx route forwards `Host`, and whether the daemon's `url.origin` equals `CLOWDY_BACKEND_PUBLIC_URL` behind it. Stage 3 must verify this before the callback goes live.
- Not checked: whether any current account screen assumes a password row exists for every user; stage 1 and stage 3 both need this confirmed.
