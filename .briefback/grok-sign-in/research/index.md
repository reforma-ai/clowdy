# Grok Build sign-in research

## Question and scope

How can Clowdy show Grok Build's account state and start its official login without reading credentials? This covers the provider interface, login runner, official authentication documentation and isolated CLI probes. Findings are current to 2026-12-02; the executable tested was Grok 1.0.98 (`11c359439e88`) on macOS.

## Findings

`apps/daemon/src/providers/grok.ts` registers only the Grok binary and ACP launch arguments. It has neither `read` nor `login`. `apps/daemon/src/providers/service.ts` therefore adds no account data or sign-in action; a ready provider with `login` is exposed with `canSignIn`, while a provider with `read` gets a background account read. `apps/daemon/src/providers/types.ts` defines both hooks. `apps/daemon/src/providers/login.ts` starts the vendor command with pipes and parses a non-loopback URL and a code matching four or five uppercase letters or digits on each side of a hyphen. It refreshes the account after successful exit.

The [official authentication guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/02-authentication.md) says `grok login` starts browser OAuth, `grok login --device-auth` starts device authorization, and `grok logout` clears cached credentials. It describes `XAI_API_KEY` as a fallback, as well as enterprise OIDC and external providers. The [official product docs](https://docs.x.ai/build/overview) describe first-launch browser login. An account login does not itself prove entitlement or available subscription usage.

With a temporary empty `HOME` and `GROK_HOME`, a minimal environment, updater disabled and no real credentials, `grok agent stdio` answered ACP `initialize` followed by `_x.ai/auth/info`. Initialize advertised `grok.com` and returned `defaultAuthMethodId: null`; auth info returned `methodId: null` and null identity fields. The same responses were observed with a synthetic `XAI_API_KEY` set, including a key with the `xai-` prefix. No API request was made to validate the synthetic key. A null method therefore cannot establish that all API-key configuration is absent.

The [official auth extension handler](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/extensions/auth.rs) implements auth info from the agent's selected `auth_method_id` and profile from `auth_manager.current_or_expired()`. It does not check token validity in that handler. A selected method or profile is not evidence that a session is currently accepted by the server; null after initialize is not sufficient to rule out other credential paths.

Under the same isolated environment, with `TERM=dumb`, `NO_COLOR=1`, `BROWSER=/usr/bin/false` and piped input/output, both `grok login` and `grok login --device-auth` printed an authorization URL and a four-by-four code, then waited. Both processes were terminated without completing authorization. This output format fits Clowdy's current parser in the tested version; successful completion and browser opening were not tested.

## Limits and open questions

No real credentials were inspected, no account was signed in, and the running Clowdy app was not touched. No signed-in account, expired login, enterprise provider, Windows installation, older Grok version, or live subscription was tested. The evidence does not establish a safe noninteractive test that distinguishes a valid subscription login from an expired, inaccessible or unvalidated one. CLI probe timeouts, malformed responses and unsupported versions must remain distinguishable from a confirmed signed-out state.

ACP `authenticate` was not exercised: its behavior with a cached login, including whether it refreshes or writes credentials, was not established in this investigation. `initialize` and auth info alone did not prove that a configured API key was selected in the synthetic probe. A safe, non-mutating positive validity check remains unverified.
