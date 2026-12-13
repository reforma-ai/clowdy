# Daemon localization contract

## Desktop and Web requests

All existing authentication, session, CSRF, proof, origin and token requirements remain in place. Existing request and response fields remain compatible.

The following POST bodies accept an optional `locale: 'en' | 'es' | 'ru'`: `/auth/register/start`, `/auth/register/resend`, `/auth/register/verify`, `/auth/register`, `/auth/register/complete`, `/auth/recover`, `/auth/reset`, `/auth/email`, `/auth/email/confirm`, `/auth/login`. Their existing responses are unchanged. Invalid explicit values produce the existing invalid-request error (400).

For an email sent by the current request, precedence is explicit body locale, highest-quality supported Accept-Language range, stored account preference (where an account is known), then English. Header ranges with invalid syntax, unsupported languages, invalid quality or q=0 are skipped. A missing/unsupported header does not update storage. Signup resend also falls back to its pending signup locale.

Successful login with explicit locale persists the choice. Verified code signup persists its pending locale, overridden by explicit locale at verification. Legacy registration completion and password reset persist an explicit locale only after token verification. Anonymous registration/recovery email requests never update an existing account preference.

`GET /auth/profile` adds optional `preferredLocale: 'en' | 'es' | 'ru'`; it is omitted for legacy accounts without a preference. `POST /auth/profile` accepts optional `preferredLocale` alongside existing name/avatar fields and returns the updated profile. This route requires the same signed-in account, proof and CSRF as before. Null, unsupported tags and regional tags are invalid explicit preferences. Send canonical supported values. A locale-only update is supported. The profile choice is the durable account preference for future mail; Accept-Language is a current-message hint.

Desktop and Web clients should forward their active canonical locale in the body of relevant auth/mail requests. Use the profile update for a deliberate account language change.

## Client translation

`MessageDescriptor` is exported from `@clowdy/protocol`:

```ts
{ key: string; values?: Record<string, string | number | boolean | null> }
```

`messageDescriptorSchema` validates this shape. Fields are additive: detailMessage, labelMessage, descriptionMessage, nameMessage, statusReasonMessage, textMessage and errorMessage appear beside the relevant English fallback field where supported. Error envelopes use messageDescriptor beside message; CommandError takes it as fourth argument, BackendError as third. Existing error codes and details retain their meanings.

Use `translateMessage(fallback, descriptor, lookup)` from protocol. The adapter's lookup resolves a key against `@clowdy/i18n/messages`, passes values and an explicit active locale, and returns undefined for unknown keys. Missing keys and lookup failures preserve the supplied fallback. Do not call arbitrary object properties without validating that a matching message function exists.

Use `delegationRoleMessages(profile)` for delegation labels and descriptions. It translates fields that still match the built-in copy and keeps translation metadata out of saved role settings.

Run usage-limit descriptors carry `until` as epoch milliseconds; format it for the active locale in the client adapter before calling the catalog function. The English daemon fallback remains readable. Daemon catalogs currently retain English values for Spanish/Russian; completing those translations belongs to the Stage 5 rollout. Transactional email catalogs contain Spanish and Russian translations now, and each message call receives an explicit locale.

## Build boundary

bundleDaemon compiles the localization catalogs before either daemon/backend bundle, including direct bundle script calls and server packaging. Daemon dev/start scripts also prepare the catalog before starting. Workspace dependencies and the parent-owned lockfile must be present. No install is performed here.

## Provider and transport messages

Composed provider timeouts and startup failures have descriptors with the provider name as a primitive value. Known authentication-required branches and cached Copilot discovery failures retain their descriptors. OpenCode connection guidance and Pi capability guidance have descriptors. RPC refusal text and arbitrary exception text remain English fallbacks without descriptors intentionally: those strings originate in another program, and are never copied into catalog interpolation values. Model names, effort names, provider IDs and account names remain provider data.

The backend task transport accepts both backend flat errors and nested command errors. It validates the descriptor before propagating it and retains the nested English message and details. Invalid descriptors are ignored without discarding error context.

The driver event errorMessage member is declared in EngineEvent and forwarded by StreamWriter into the protocol tool body.
