# Kimi Code

## Summary

Moonshot's current CLI. ACP works. Without an account it stops at `session/new` and does not list models or modes. Sign-in is a device-code command, `kimi login`. Quota in the docs is the TUI command `/usage`, not a `kimi` subcommand.

## Measured

Installed `@moonshot-ai/kimi-code@2.8.1` under `/tmp/clowdy-cn-agents/kimi`. Node v22.16.0. Command: `kimi acp`. Probe environment had no keys. `HOME` was under `/tmp`.

`initialize` returned protocol 1, `agentInfo` `Kimi Code CLI` `2.8.1`.

Auth methods: one, id `login`, type `terminal`, name "Login with Kimi account", args `["--login"]`.

Capabilities included `loadSession`, prompt image and embedded context, session `list`, `resume`, `close`, `delete`, `fork`, `additionalDirectories`, and `auth.logout`.

`session/new` returned `-32000` `Authentication required`. Stderr: `no provider configured; complete onboarding via /login or the providers endpoint`. No prompt was sent.

`kimi --help` lists `acp` and `login`. `kimi login --help` says device-code flow, with `--region` `mainland-cn` (kimi.com) or `global` (kimi.ai). `kimi usage --help` printed the main help, so `usage` is not a subcommand. With an empty temp home, `kimi provider list` printed `No providers configured.` and `kimi provider list --json` printed `{ "providers": {}, "models": {} }`. That is a machine-readable empty config, not a quota.

## Docs, not run

`https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command` describes the same `kimi login` device-code flow. `https://www.kimi.com/code/docs/en/kimi-code-cli/reference/slash-commands.html` gives `/login`, `/logout`, `/usage`, and `/status`. `/usage` is token use, context, and quota. The ACP reference (`docs/en/reference/kimi-acp.md` on `MoonshotAI/kimi-code`) says `initialize` returns the auth method and `session/new` returns `configOptions` and `modes`. This probe never got that far.

The membership page says Plus and above include Kimi Code, and that the console shows remaining quota. See [subscriptions.md](subscriptions.md).

## Constraints

Clowdy does not call `authenticate`. A provider can still show `kimi login` the way it shows `claude auth login`, if a finished login is enough for a later `kimi acp` to accept `session/new`. That was not tested.

## Open questions

- The `session/new` payload after `kimi login`, including model ids and whether any option is a permission mode.
- A machine-readable quota. `/usage` is inside the TUI.
