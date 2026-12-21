# Account-wide trust for remote control

**Goal:** Approve each client once for remote control of the machines owned by its account, and manage active sessions in Account.

**Tasks:** CLO-829

## Decisions

- An authenticated client can see its enrolled machines and use the existing scoped cloud features. Full remote workspace access requires client approval and an enabled target.
- Confirm the first client from the local UI or terminal of an already enrolled machine. Confirm subsequent clients with a short-lived code displayed by a trusted client of the same account. The receiving client enters the code in its own signed-in flow.
- Prompt for confirmation immediately after a new client's sign-in. Leave scoped work available while confirmation is pending. On a trusted desktop, show one actionable request in the title band after the space tabs, or after navigation when the tabs are hidden. Use the shared Button and Popover to show the requesting client and a Show code action. When the request is hidden, completed, canceled or expired, show the next eligible request in the same place. Retain hidden pending requests in Account until expiry. Email is a recovery channel.
- Restrict physical bootstrap to the existing first eligible host. Retain the anchor when the host leaves so a login alone cannot bootstrap from another newly enrolled host. Use verified-email recovery when the anchor and trusted clients are unavailable.
- Preserve machine registrations and organization-scoped access. Old per-machine controller approvals confer no new account access. The user accepts re-approving existing clients.
- Port the Active sessions entry, session cards, current-session badge, per-session Sign out, Sign out others and sidebar Sign out from Reforma. Use Clowdy account identities, session operations and design-system components. Add remote trust status and controls to the same account surface.
- Keep enrollment by code. This device shows the remote-access setting and places any physical confirmation code beside its name. Controller lists and revocation live under Account. Mac and Linux share the server authorization policy.

## Stage 1 — Active sessions from Reforma

**Tasks:** CLO-830

**Depends on:** None.

Port the UI and wire it to the existing browser and desktop session APIs. Show accurate device and activity metadata when the backend has it. Implement Sign out others using the authenticated current identity. Keep current-client sign-out behavior on web and desktop.

- [x] Complete

**Read:** Reforma `apps/front/src/admin/modals/profileSettings/security/SecurityTab.tsx`, `SecurityTab.module.css`, and `ProfileSettingsContent.tsx`.

**Files:** Clowdy `packages/app/src/features/settings/account/AccountPage.tsx` and its styles, `packages/app/src/features/settings/SettingsWindow.tsx`, session bridge and auth contracts as needed. Use shared list and settings components. Add focused session behavior coverage.

**Session contract:** The frontend reads browser sessions and desktop credentials from the account bridges. The daemon supplies current-session flags and available client labels and activity timestamps. It supports per-session sign-out and atomic sign-out-others through both browser and desktop authentication.

**Done when:** Account presents the Reforma session list layout, identifies the current session and signs out the chosen client or all other clients without terminating the current session.

**Verify:** Focused account, web workspace and session tests, plus scoped lint and typecheck.

**Commits:** 056e5f4c7 — Reforma Active sessions and session revocation. The focused app suites passed 159 tests, including the session interactions. Desktop backend service passed 64 tests. App and Desktop typechecks passed.

## Stage 2 — Approve and revoke an account client

**Tasks:** CLO-831

**Depends on:** None.

Build the account-trust state and challenge operations against authenticated client identities. Use a stable browser session ID across bearer renewal and the issued credential ID for desktop. Require explicit code creation by a trusted account client or by the anchored worker for initial approval. Bind recovery to the same pending client and the verified email address stored on the account. Deploy the hosted authorization change with Stage 3, once people can confirm and recover from both surfaces.

- [x] Complete

**Files:** Clowdy `apps/daemon/src/backend/` auth, machines, schema migrations and tunnel authorization, `packages/protocol/src/backend.ts`, integration fixtures and tests.

**Contract:** `GET /v1/client-trust` returns current trust state and authorized pending requests. `POST /v1/client-trust/request` opens a pending request for the caller. `POST /v1/client-trust/code` issues a code for a request after trusted-client or physical anchor verification. `POST /v1/client-trust/confirm` accepts the code from its requesting client. `POST /v1/client-trust/recovery` requests verified-email recovery for the caller's pending request. `DELETE /v1/client-trust/:id` revokes approvals and active remote access for that client. Write typed payloads in the protocol before consumer integration. Additive APIs can be verified independently. Keep browser and desktop sign-out semantics and coordinate any shared auth file edits with Stage 1.

**Done when:** An approved client can control all enabled owned hosts, an unapproved client cannot, confirmations survive browser bearer renewal, and revocation closes active remote access. Cover host bootstrap, email recovery, cross-account denial, expired codes and old approvals.

**Verify:** Focused daemon tests for client trust, auth, machine tunnels, and both database implementations.

**Commits:** 056e5f4c7 — Account trust, enrollment, recovery and revocation. The final daemon group passed 37 tests. Upgrade and locale passed 23. Disposable PostgreSQL 15 import and runtime suites passed 40 tests across both dialects. Daemon and protocol typechecks and independent review passed.

## Stage 3 — Confirm a client from desktop, web and Linux

**Tasks:** CLO-832

**Depends on:** Stages 1 and 2.

Show the new client its confirmation form and let trusted clients read and complete approval requests. Use the enrolled worker's credential through the local daemon or Linux CLI to display the first code. Restrict the local presentation path to the owner operating that host. Keep worker enrollment by code and use a separate explicit remote-access setting. Remove the empty controller panel and the machine-scoped controller list. Surface the physical code in the This device header and account-wide status and revocation in Active sessions.

- [x] Complete

**Files:** Clowdy `packages/app/src/features/backends/MachinesPage.tsx`, `RemoteControlDialogs.tsx`, Account, desktop/web workspace entry points, `apps/daemon/src/http/backendWorker.ts`, `apps/daemon/src/backend/worker/cli.ts`, protocol route allowlists, relevant tests, `README.md` and `CHANGELOG.md`.

**Done when:** A signed-in new client can see the machines, confirm from an already enrolled host or trusted client, control all enabled owned machines and be revoked in Account. Email recovers access. No per-machine controller panel remains.

**Verify:** Focused browser, app, desktop, protocol and daemon tests, independent review and direct checks for the integrated flow.

**Commits:** 056e5f4c7 — Integrated title-band confirmation, Account and local Mac/Linux surfaces. The focused app suites passed 159 tests and WebWorkspace passed 5. Host CLI and email delivery to a test mailer passed in the daemon group. Scoped Biome and shell syntax checks passed.

The stages share one integration commit so the backend authorization change and confirmation interfaces enter the branch together. The live Cloud deployment, visual behavior and packaged Linux service were untested.
