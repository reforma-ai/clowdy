# DeepSeek Harness

## Summary

The largest download count in this set, and not a registry agent. `dsh --profile acp` is an ACP profile inside `@deepseek-ai/dsh`. The package requires Node `>=24.9.0`. On Node 22.16.0 the bin exits 0 and speaks nothing. On Node 26.5.0 it opens a session with no account, offers one model slot, and the prompt asks for `DEEPSEEK_API_KEY`. DeepSeek's API is pay-as-you-go. There is no DeepSeek coding subscription.

## Measured

`npm view @deepseek-ai/dsh` reported version `0.2.2-rc.5` and bin `dsh`. Installed that version under `/tmp/clowdy-cn-agents/dshcli` (679 packages). `@deepseek-ai/dsh-acp@0.0.1-rc.1` was installed first and has no bin. Its README says the runnable server is `pnpm --dir … demo:acp` or `dsh --profile acp`.

Node v22.16.0. `import.meta.main` is `undefined`. `lib/bin.js` runs only inside `if (import.meta.main)`. `dsh --version`, `dsh --help`, and `dsh --profile acp` all exited 0 with empty stdout and stderr. The probe's `initialize` never got a byte.

Node v26.5.0 (`/opt/homebrew/Cellar/node/26.5.0/bin/node`), `DSH_HOME` under `/tmp`. `dsh --version` printed `0.2.2-rc.5`. `dsh --profile acp` then:

- `initialize` protocol 1, `agentInfo` `deepseek-harness-acp` version `0.0.1`, `authMethods` `[]`
- prompt capabilities all false
- session capabilities `close`, `list`, `resume`
- `session/new` succeeded. No modes. Config options:
  - `model`, category `model`, current value the string `["deepseek-official","deepseek-v4-flash"]`, one choice named `DeepSeek`
  - `reasoning_effort`, category `thought_level`, current `high`, choices Off, Low, High, Max
- `session/prompt` returned `-32603` with message `Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it), or export DEEPSEEK_API_KEY in the launching environment`

The agent version `0.0.1` is what the handshake said. The CLI version is `0.2.2-rc.5`. They are not the same number.

## Docs, not run

`node_modules/@deepseek-ai/dsh/README.md`: `dsh --profile acp` serves ACP until disconnect. The acp package README says `authenticate` is a no-op, images are rejected, and there is no mode picker, title, or usage on the wire. The live `session/new` did include a model select and a thought level, which is more than that README's "no configuration pickers" sentence. Trust the probe for this build.

DeepSeek API pricing (`https://api-docs.deepseek.com/quick_start/pricing/`) is per token, models `deepseek-flash` and `deepseek-v4-pro`. No coding-plan SKU on that page. Volcengine documents pointing this harness at Ark Coding Plan (`https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-deepseek-harness`). That is Ark's plan, not DeepSeek's.

## Constraints

Default Node on this machine cannot start the CLI, and the failure looks like success (exit 0, no output). A provider would need Node 24.9 or newer and a place to put `DEEPSEEK_API_KEY`. The model option's current value is a JSON array encoded as one string, with a single display name `DeepSeek`.

## Open questions

- A signed-in or key-present prompt, tool calls, and whether `usage_update` ever arrives. The README says usage stays off the wire. Not rechecked with a key.
- `dsh` has no `whoami` in `--help`. The web Models page is the credential store named in the error.
