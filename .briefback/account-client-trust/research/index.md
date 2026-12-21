# Remote-control clients and account sessions

Task CLO-829

## Existing behavior

- Browser bearer credentials rotate under the stable browser session managed by `apps/daemon/src/backend/auth.ts`. Desktop sign-ins have an issued credential identifier. The account-trust ID represents the browser session or desktop credential rather than the bearer token itself.
- Worker enrollment and controller approval were separate. `apps/daemon/src/backend/machines.ts` stored per-target controller grants, and the remote workspace tunnel rechecked authority on live connections. Existing grants may include another user's client. The account-trust model requires a fresh approval and keeps machine registrations.
- The enrolled host already has an outbound worker credential. A local presentation route can use it to confirm the first client without giving that credential to the renderer. A newly enrolled host must not displace an existing physical anchor.
- Clowdy's Account already lists browser and desktop credentials via `packages/app/src/bridge/webAuth.ts`. Reforma's `apps/front/src/admin/modals/profileSettings/security/SecurityTab.tsx` supplies the Active sessions entry, card layout and sign-out interactions. Its `apps/front/src/editor/control/ControlStatus.tsx` and adjacent StatusPill supply the top-bar treatment.
- SSH reverse forwarding uses the embedded backend's primary loopback listener. Its compatibility path is distinct from hosted access and the optional TLS network listener.

## Verification boundaries

Use the existing SQLite, disposable PostgreSQL, authenticated workspace tunnel and loopback worker fixtures. Check stable browser trust across bearer renewal, token-bound first confirmation, verified-email recovery, rejection of retired per-target approval, and revocation with open streams. Browser and desktop interaction tests can exercise the approval panel and sign-out control without deploying the web application.
