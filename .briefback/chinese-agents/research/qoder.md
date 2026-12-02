# Qoder

## Summary

Alibaba's Qoder CLI. ACP stops until `qoder login`. Logged-out account state is a JSON command. Credits are a Qoder subscription, not the Alibaba Coding Plan, though the plan's tool list includes Qoder.

## Measured

Installed `@qoder-ai/qodercli@1.1.104` under `/tmp/clowdy-cn-agents/qoder`. Node v22.16.0. Command: `qoder --acp`. No token in the environment (`QODER_PERSONAL_ACCESS_TOKEN` was not set).

`initialize` returned protocol 1, `agentInfo` `qoder-cli` / `Qoder CLI` / `1.1.104`. One auth method, id `qodercli-login`, name "Use qodercli login", with no args in the payload. Capabilities included `loadSession`, image and embedded context, and session `list`, `resume`, `close`, `delete`, `fork`, `additionalDirectories`.

`session/new` returned `-32000` "Authentication required: Authentication is required." No models and no prompt.

`qodercli status` printed `Version: 1.1.104` and `Account: Not logged in`. `qodercli status -o json` printed:

```json
{ "logged_in": false, "version": "1.1.104", "allow_byok": 0 }
```

`qoder --help` lists `login` ("Sign in to your account") and `status` ("Show session status"). The logged-out `status` output above is the account, not a session.

## Docs, not run

`https://docs.qoder.com/cli/acp`: `qoder --acp`, and the same login as the CLI. `qoder login` opens a browser. `QODER_PERSONAL_ACCESS_TOKEN` is accepted from the environment. Usage of credits is the website Usage page (`https://docs.qoder.com/account/pricing`), not a CLI field in the status JSON above. Prices: [subscriptions.md](subscriptions.md).

Alibaba Cloud Community posts introduce Qoder as an Alibaba product, starting with `https://www.alibabacloud.com/blog/introducing-qoder-agentic-coding-platform-for-real-software_603349` (2026-07-10).

## Constraints

`status -o json` is a real signed-out read. It does not include credits. ACP will not open a session until login or the personal access token.

## Open questions

- `session/new` after login: models, modes, and whether `status` grows a usage field. Not run.
