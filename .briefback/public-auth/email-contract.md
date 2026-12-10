# Public email accounts: browser contract (stage 1)

Task: CLO-742. Backend: `apps/daemon/src/backend/publicAccounts.ts`, routes in `authHttp.ts`, types in `packages/protocol/src/backend.ts` (`BackendAuthCapabilities`, `BackendBrowserAccount`, `BackendAuthRoutes`).

All routes live on the existing `/auth/*` browser boundary and keep its rules: same-origin `fetch`, an `Origin` equal to the page's origin (or `Sec-Fetch-Site: same-origin` for `GET`), `content-type: application/json`, bodies up to 4 KB. Routes marked **session** need the session cookie and `x-clowdy-proof`; session `POST`s also need `x-clowdy-csrf`, exactly like the existing administration routes. Public routes take exactly the listed fields; any other field is `400 invalid`.

Errors keep the existing shape `{ "error": code, "message"?: text }`: `400 invalid`, `401 unauthorized`, `403 forbidden`, `404 not_found` (the flow is off here), `409 conflict` (the link is used, expired or no longer applies), `429 rate_limited` (with `retry-after`). Show `message` when present; it is written for people.

## Discovery

`GET /auth/capabilities` (no session) → `BackendAuthCapabilities`

```json
{
  "backendId": "…",
  "publicOrigin": "https://clowdy.example.com",
  "registration": true,
  "passwordRecovery": true,
  "emailVerification": true,
  "organizationCreation": true,
  "providers": []
}
```

- Every flag is `false` unless the backend is configured for it, and also `false` when the page is not at `publicOrigin` (the same backend reached by another allowed name). The matching routes then answer `404`. Hide what is `false`.
- `registration` and `organizationCreation` go together (public signup). `passwordRecovery` and `emailVerification` need only mail delivery.
- `providers` stays empty until social sign-in (stage 3); the web should already render nothing for an empty list.
- Read it before the sign-in screen renders. A failure means everything is off.

## Emailed links

Links always use the configured `publicOrigin` and a dedicated page path, and carry a one-time token in the fragment, like the existing `#setup=` and `#invitation=` links. Read it, then remove it from the URL with `history.replaceState` before any request:

| Fragment | Page | Lifetime |
| --- | --- | --- |
| `/signup#register=TOKEN` | Finish registration | 24 hours |
| `/reset-password#reset=TOKEN` | Choose a new password | 30 minutes |
| `/login#email=TOKEN` | Confirm an address for an existing account (needs that account signed in) | 24 hours |

A token is base64url, 43 characters (up to 128 accepted). Every token works once.

## Registration

1. `POST /auth/register` `{ "email": string }` → `{ "ok": true }`. Always the same answer for a valid address, whether or not it has an account; say "Check your email". An address that already has an account receives a notice without a link. Invalid address → `400`. The address is trimmed and lowercased.
2. The person opens `#register=TOKEN`. `POST /auth/register/inspect` `{ "token" }` → `{ "email": string, "expiresAt": number }`, or `409` when the link is used, expired or the address got an account meanwhile ("This link no longer works", offer to register again or sign in).
3. `POST /auth/register/complete` `{ "token", "name", "password" }` → `{ "ok": true, "userId": string }`. `name` 1–200 characters after trimming; `password` 12–256 characters. `409` as in step 2. The password is chosen here, by whoever holds the mailbox, not at step 1.
4. No session is created. Sign in right away with `POST /auth/login` `{ "login": email, "password" }` using what was just typed, then continue to the Desktop consent screen when the page carries `?desktop=…&state=…`, or to the account page.

Resend: call step 1 again. Extra requests are accepted with the same answer but send nothing when the address had a mail of that kind in the last minute, already holds 5 live links, or the backend reached its mail limit (300 a minute); tell the person that a new email can take a minute.

## Sign-in

`POST /auth/login` `{ "login", "password" }` (unchanged response). `login` is a username (legacy, setup-link and invitation accounts) or a verified email address. One field labelled "Email or username" covers both.

## Password recovery

1. `POST /auth/recover` `{ "email" }` → `{ "ok": true }` for any valid address; only an active account with that verified address gets a `#reset=` link.
2. `POST /auth/reset` `{ "token", "password" }` → `{ "ok": true }`; `409` when the link is used or expired, `400` for a password outside 12–256.
3. A reset ends every browser session and Desktop sign-in of the account (as the administrator's recovery link does). Send the person to sign in with the new password.

Accounts without a verified email recover only through the administrator's CLI link, as before.

## Account and address (session)

- `GET /auth/account` → `BackendBrowserAccount` `{ id, name, login: string | null, email: string | null }`. `login` is the username, or the address an account registered with.
- `POST /auth/email` `{ "email", "password" }` → `{ "ok": true }`, sends a `#email=` link to that address. `password` is the account's current password: a wrong one is `403` with `message` "The password is incorrect" (not `401`, so the page must not sign out). An address that already belongs to any account gets no mail; the answer is the same.
- `POST /auth/email/confirm` `{ "token" }` (**session**, the same account that asked) → `{ "ok": true }`; `409` when used, expired, asked by another account, or the address was taken meanwhile. When the `#email=` page has no session, sign in first and keep the token in memory, then confirm. On success: a username stays the username; an account that signs in with an address moves to the new one; the previous address gets a notice.
- A password reset or any sign-out-everywhere drops pending `#email=` and `#reset=` links of the account.

## Own Organizations (session)

`POST /auth/organizations` `{ "name" }` → `BackendTeam` `{ id, name }`. The caller becomes its only administrator with All Spaces. Needs `organizationCreation` and a verified email: otherwise `403` with `message` "Verify your email to create an organization". At most 10 per account (`409` with a message). After creation, reload `GET /auth/directory`; existing administration screens (Spaces, invitations, members, policy) then work for it. Access to anyone else's Organization still comes only from an invitation (`POST /auth/invitations/accept`).

A newly registered account has no Organization: `GET /auth/directory` returns empty `organizations` and `spaces`. Offer "Create an organization" there, and keep invitation acceptance as it is.

## Unchanged

Setup and recovery links from the CLI (`#setup=`), invitation inspect/register/accept, username sign-in, sessions, revocation and Desktop start/poll/authorize behave as before.

## Backend configuration (for stage 4 and the docs)

Environment of the backend role; the desktop's local backend (`CLOWDY_BACKEND_LOCAL=1`) ignores all of them. Invalid or incomplete combinations refuse startup.

| Variable | Meaning |
| --- | --- |
| `CLOWDY_BACKEND_PUBLIC_URL` | Canonical external origin, `https://host[:port]`, nothing after it. Required by mail. |
| `CLOWDY_BACKEND_PUBLIC_SIGNUP` | `1` enables registration and own Organizations. Needs mail and the web pages. |
| `CLOWDY_BACKEND_MAIL` | `smtp`, or `file` (development only). |
| `CLOWDY_BACKEND_MAIL_FROM` | Sender, `Clowdy <no-reply@example.com>` or a bare address. |
| `CLOWDY_BACKEND_SMTP_HOST`, `_PORT` | SMTP server; port defaults to 587 (465 with implicit TLS). |
| `CLOWDY_BACKEND_SMTP_TLS` | `starttls` (default, required), `implicit`, or `none` (development only). |
| `CLOWDY_BACKEND_SMTP_USER`, `CLOWDY_BACKEND_SMTP_PASSWORD_FILE` | Together or not at all; the password is read from the file. |
| `CLOWDY_BACKEND_MAIL_DEVELOPMENT` | `1` allows the file mailer, `SMTP_TLS=none` and an `http://` loopback public URL; logs a warning. Never for real accounts. |
| `CLOWDY_BACKEND_MAIL_DIR` | Absolute folder for the file mailer (one private JSON file per message). |

For the local Docker acceptance, a disposable SMTP capture (Mailpit or similar) on the private network fits `CLOWDY_BACKEND_MAIL=smtp`, `CLOWDY_BACKEND_SMTP_TLS=none`, `CLOWDY_BACKEND_MAIL_DEVELOPMENT=1`, with `CLOWDY_BACKEND_PUBLIC_URL=https://clowdy.localtest.me` (or whatever origin nginx serves). The page must be opened at exactly that origin.


## CLO-742 signup code follow-up

The `/signup` page now collects name, email and password first, following Reforma's SignupPage → EmailCodeForm sequence. `POST /auth/register/start` accepts `{name,email,password}` and returns `{ok:true}` with a backend/origin-specific HttpOnly SameSite=Strict challenge cookie (Secure and `__Host-` on HTTPS). The code is delivered by the configured mailer. No user, password login, verified address or membership exists yet.

`POST /auth/register/verify` accepts `{code}` and requires that cookie. A matching six-digit code creates a verified account and browser session atomically, returning the login response including its origin-scoped proof. The browser stores the proof through the existing auth helper. `POST /auth/register/resend` accepts `{}` and replaces the code, using the same cookie. The challenge lasts 15 minutes total, permits five verification attempts and five sends, and spaces sends by at least a minute. Resend does not reset expiry or attempts. Durable address/global mail limits also apply. Pending password and code are hashed; no email is reserved. Concurrent pending registrations lose authority once the address is registered. Existing accounts are never changed by signup.

Schema v17 adds pending_signups with a private v16 backup before migration. Existing registration link endpoints and fragment entries remain available for compatibility; invitation, recovery, OAuth and Desktop consent contracts are unchanged. The web uses the existing shared Input primitive for the code, with one-time-code autocomplete and an explicit Verify action; a segmented CodeInput is not available in Clowdy.
