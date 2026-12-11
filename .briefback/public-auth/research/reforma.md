# Reforma authentication reference

Paths in this document are relative to /Users/bionic/WORK/Reforma/reforma.

## UI

- `apps/front/src/auth/_shared/AuthLayout.tsx` owns the persistent split shell; `Auth.module.css` has a 40% left column, minimum 420px, centered form width at most 500px, shared spacing, header/footer, and presentation panel. It also contains the Reforma-specific Match-3 and onboarding/editor presentation machinery, which is not necessary to reproduce the form experience.
- `apps/front/src/auth/_shared/{AuthHeading,AuthCaption,AuthDivider,AuthFormError,AuthButton,FormField,EmailCodeForm,SocialButtons,AuthFormTransition}.tsx` are the useful reusable presentation patterns. Social buttons display provider branding and a last-used marker. Keep form accessibility, error and busy states, labels and responsive design, adapting imports to Clowdy components/styles.
- `apps/front/src/auth/{login/LoginPage,signup/SignupPage,forgot-password/ForgotPasswordPage,reset-password/ResetPasswordPage}.tsx` show the user journeys. The source app also has desktop authorization, OAuth authorization, passkey and two-factor screens. The workspace/project onboarding logic is Reforma-specific.

## Email account lifecycle

- `apps/front/src/api/auth.ts`: signup starts a pending challenge, confirm and resend finish the challenge; forgot/reset endpoints request and apply emailed password reset links.
- `apps/api/src/users/auth/auth.controller.ts` is the Nest HTTP boundary.
- `apps/api/src/users/auth/auth.service.ts`: register validates the address, hashes the password, starts a pending email confirmation and sends a code; completeRegistration consumes the challenge, creates an account and email identity, optionally provisions a default workspace, and issues a session. The existing account is not created until email confirmation. The service also supports resend, verified email change, forgot and reset.
- `apps/api/src/users/auth/email-codes/email-codes.service.ts` is the dedicated challenge mechanism. The Reforma service depends on its own Redis, Nest services, user repository and mail service. Reuse lifecycle semantics and UI, not its surrounding infrastructure.
- The account recovery flow uses the registered address, expiring links and password-change invalidation. Clowdy already has its own session revocation mechanism.

## Social identity reference

- `apps/front/src/auth/_shared/SocialButtons.tsx` lists ChatGPT, Google, GitHub and Apple; the Reforma-specific web popup integration uses `useOAuthPopupListener.ts`.
- `apps/api/src/users/auth/providers/{google,github,apple,openai}/` contain separate provider controllers, modules, services and configuration definitions.
- `apps/api/src/users/auth/social-sign-in.service.ts` coordinates verified provider callbacks and browser/Desktop sign-in. `oauth-state.ts` and `oauth-browser.ts` contain flow state and browser binding. `identities/` stores provider account associations.
- Google service uses Google's OAuth client and authenticates a provider ID token; GitHub queries account identity and verified email using its token. These are account sign-in integrations, separate from Clowdy's worker GitHub App integration.
- Provider configuration must use new Clowdy-specific clients and credentials (not Reforma production configuration). Use maintained provider libraries, fixed registered callback origins and verified provider identities.

## Limits

Only the sign-up/reset portions of the Reforma API and representative social provider and layout files were inspected. The exact Apple/ChatGPT setup, MFA, passkeys, mail provider and all UI transitions have not been traced or tested.
