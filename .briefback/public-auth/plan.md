# Public backend authentication

**Goal:** Enable complete public account flows and redesign the web authentication pages.
**Tasks:** CLO-742.

**Decisions**
- Public registration is enabled explicitly per backend; local Desktop startup remains private.
- New verified users can create their own Organizations; existing Organization access requires invitation.
- Email registration and recovery use verified email and configurable delivery. Existing username accounts and CLI setup remain supported.
- Google and GitHub are the first social providers. Use separate Clowdy application credentials, never Reforma credentials. Unconfigured providers are hidden.
- Social sign-in uses standard OAuth/OIDC libraries (including jose if needed); provider-verified email is required for registration. Social-only registration does not require SMTP. Existing accounts are never silently merged; explicit account linking and unlinking are part of the account UI.
- Explicit Desktop consent remains unchanged. The externally visible HTTPS origin is configured explicitly.
- Adapt Reforma's responsive authentication shell, form patterns and visual language to Clowdy branding.

## Stage 1 — Verified email account lifecycle

**Depends on:** None.
- [x] Complete
  - [x] Configuration and public capability discovery
  - [x] Email registration, verification, resend, password recovery, legacy account compatibility
  - [x] Self-service Organization creation for public accounts

**Done when:** A newly verified account signs in and creates its own Organization; invitations and existing account flows still work.
**Verify:** Focused backend auth, access and migration tests, daemon typecheck and lint.
**Review and checks:** Independent review complete; 347 backend/server tests passed, scope lint and protocol typecheck passed. Daemon typecheck reports existing browser-electron test typing errors. Real mail acceptance pending.
**Commits:** Integrated implementation commit (see branch history).

## Stage 2 — Authentication page design

**Depends on:** None for reusable visual shell; Stage 1 for complete forms.
- [x] Complete
  - [x] Responsive, accessible Clowdy authentication shell inspired by Reforma
  - [x] Registration, verification, recovery and existing sign-in/consent screens connected to public capabilities

**Done when:** The browser supports all available account flows, including legacy accounts and invitations.
**Verify:** Web tests, typecheck, build and visual checks.
**Commits:** Integrated implementation commit (see branch history).

## Stage 3 — Social sign-in

**Depends on:** Stage 1.
- [x] Complete
  - [x] Configurable Google and GitHub authentication with provider identity storage and verified account handling
  - [x] Browser buttons and return flow, preserve Desktop consent
**Done when:** Configured providers support sign-in and public account creation; unconfigured providers are hidden.
**Verify:** Focused backend and web tests, configuration review; real provider acceptance requires separate credentials.
**Commits:** Integrated implementation commit (see branch history).

## Stage 4 — Integrated Docker acceptance

**Depends on:** Stages 1–3.
- [ ] Complete
  - [x] Review integrated work and verify affected suites
  - [x] Update README, CHANGELOG, configuration docs
  - [x] Build and deploy to existing local Docker Backend with persistent data and HTTPS
  - [ ] Verify browser email lifecycle using a disposable mail capture and Desktop consent
**Commits:** None yet.

**Integrated evidence:** 358 daemon/backend/server tests passed, 1 existing skip; 52 web tests, web typecheck and lint passed. ARM64 server package built and deployed over the existing Docker data volume. The backend identity was preserved; schema 14 and 15 backups exist. The actual deployed HTTPS API completed registration, verification, login, self-service Organization creation, recovery, session revocation and new-password login using private file mail capture and a synthetic account. Both nginx hosts return HTTP 200. Native browser/desktop consent and real SMTP/Google/GitHub acceptance remain unchecked. Provider credentials are not configured, so social buttons are hidden. Daemon typecheck reports unrelated browser-electron test errors.


## CLO-742 signup code follow-up — implemented, awaiting parent review

- Credentials precede email verification; browser-bound pending registration creates no account until verification
- Added schema v17 migration, bounded verification/resend and atomic account/session creation
- Preserved legacy registration links, recovery, invitations, OAuth and desktop consent
- Evidence: email-contract.md and signup-code-verification.md
- No commit, deployment or running-app restart authorized; parent owns independent review and integration
