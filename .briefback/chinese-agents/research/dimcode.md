# DimCode

## Summary

ArcShips, site `https://dimagent.cn/` (Chinese). Small weekly downloads. ACP requires credentials and advertises no way to sign in. Not worth a provider.

## Measured

Installed `dimcode@0.5.36` under `/tmp/clowdy-cn-agents/dim`. Node v22.16.0. Command: `dimcode acp`. No credentials.

`initialize` returned protocol 1, `agentInfo` `dimcode` / `DimAgent` / `0.5.36`, `authMethods` `[]`. Capabilities included `loadSession`, image and embedded context, and session `fork`, `list`, `resume`, `close`.

`session/new` returned `-32000` "Authentication required: Provider credentials are required." No models and no prompt.

`dim auth status` printed `Not authenticated`. `dim usage --json` printed `Not signed in to DimAgent. Run: dim auth login --provider dimcode-api-oauth`. `dim auth --help` lists `login`, `logout`, `refresh`, `status`, `recover`. So a logged-out machine can already be told apart from a signed-in one, and the usage command exists. Neither was given an account.

## Docs

The homepage is a product demo. It mentions a Free + Plus subscription inside the demo copy. It is not a price table, and those figures are not quoted here. No ACP registry repository.

## Why it stays off the list

4,155 downloads in the week ending 2026-12-01. The handshake asks for credentials and offers no auth method, so a client cannot discover `dim auth login` from `initialize`.
