# Public backend authentication

Task: CLO-742. Scope: Reforma authentication UI and public account flows, Clowdy's current browser and Desktop authentication, and decisions for reuse. The two applications have independent accounts.

## Summary

Reforma already offers email/password registration with email code confirmation, email/password sign-in, password recovery by email, and Google, GitHub, Apple and ChatGPT sign-in. It also supports passkeys, two-factor authentication and account identity management; these are larger independent capabilities. Its visual shell is a responsive split layout, with a form column, branded header/footer and an animated presentation column. Clowdy can adapt the layout and small shared form components while retaining its own branding, storage, account permissions and device consent.

Clowdy currently has CLI-issued setup/recovery links, invitation registration, username/password sign-in, browser session revocation and Desktop code consent. It has no outbound mail, verified email field or social identity storage. A registration flow for new users cannot confer access to existing Organizations. Preserving existing token, username and invitation accounts is essential.

## Reference map

- [Reforma authentication](reforma.md): UI components, account flows and provider integrations in the source repository.
- [Clowdy authentication](clowdy.md): existing flow boundaries and constraints.

## Product decisions

- Public registration can be enabled per backend, with a clear disabled state for private/self-hosted instances; the local Desktop backend should remain registration-free.
- New users can get a personal Organization by default, or join an existing Organization only through its explicit invitation. Do not use matching email domains to grant membership.
- Email registration and recovery require verified addresses and a configured delivery service. Use a disposable mail capture service in the local Docker fixture, independently of production mail. Choose the production mail provider and sender separately.
- Google and GitHub are natural initial social providers for a developer product, with individual client registration/configuration. Apple and ChatGPT are present in Reforma, but require separate provider setup beyond standard basic sign-in. Confirm the intended provider set and defer MFA/passkeys unless explicitly included.
- Maintain existing username logins and account IDs; decide how a legacy account can add a verified recovery email. Social identities must not silently attach to existing legacy accounts.
- The OAuth callback and public URLs need the backend's canonical external HTTPS origin, including when the local Docker fixture is served through nginx. Browser sign-in should still lead to the existing explicit Desktop approval step.

## Coverage

Code-reading only. No changes to source, credentials, installations, or account data. No browser flows or live providers were run. No configuration secret files were read. Current provider registration requirements and production email delivery were not researched online; verify applicable official documentation when implementing.
