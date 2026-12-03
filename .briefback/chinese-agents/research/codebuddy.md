# CodeBuddy

## Summary

Tencent's CLI. High weekly downloads, no public repository, ACP stops at authentication. Four login names, no agent name in `initialize`, and `--help` has no usage command.

## Measured

Installed `@tencent-ai/codebuddy-code@2.188.1` under `/tmp/clowdy-cn-agents/codebuddy`. Node v22.16.0. Command: `codebuddy --acp`. No keys.

`initialize` returned protocol 1. There was no `agentInfo`. Auth methods:

- `iOA`, "Login with iOA"
- `external`, "Login with Google/Github"
- `internal`, "Login with WeChat"
- `selfhosted`, "Login with Enterprise Domain"

Capabilities included image and embedded-context prompts and `loadSession`. Vendor flags that were true: `delegateToolsSupport`, `multitaskSupport`, `metaPromptSupport`. False: `mainAgentSupport`, `toolModeSupport`, `codeModeSupport`. No `sessionCapabilities` object.

`session/new` returned `-32000` `Authentication required`, data `{ "category": "auth" }`. No models and no prompt.

`codebuddy --help` confirms `--acp` as ndJSON on stdio. Commands include `config`, `mcp`, `doctor`, `update`, `install`, and session process commands. None is `login`, `status`, or `usage`. `codebuddy doctor` was started and did not return within 30 seconds; the process was killed. Its output is unknown.

## Docs, not run

`https://www.codebuddy.cn/docs/cli/quickstart`: first run offers Chinese site, international site, enterprise domain, or iOA, then a browser. `https://www.codebuddy.cn/docs/cli/iam`: `CODEBUDDY_API_KEY`, and for the China site `CODEBUDDY_INTERNET_ENVIRONMENT=internal`. Also `CODEBUDDY_AUTH_TOKEN` and an `apiKeyHelper` script. Prices: [subscriptions.md](subscriptions.md).

## Constraints

The ACP auth method ids are not shell commands. The docs' login is an interactive browser menu. A provider that only launches `--acp` will sit on `-32000` until that login has been done somehow. This pass did not find a `codebuddy login` subcommand.

## Open questions

- Which of the four ACP methods Clowdy could run without a terminal UI.
- Where a signed-in CLI stores the account, and whether any command prints credits. `doctor` did not answer in time.
