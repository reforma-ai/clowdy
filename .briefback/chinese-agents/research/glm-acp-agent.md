# glm-acp-agent

## Summary

Not Zhipu's client. Stefan de Vogelaere's ACP process, 88 GitHub stars, 12,409 npm downloads in the week ending 2026-12-01. It speaks ACP and lists GLM models with no key. The prompt then fails. Zhipu's product is ZCode plus the coding-plan endpoints. Do not add this package as Clowdy's GLM provider.

## Measured

Installed `glm-acp-agent@1.19.0` under `/tmp/clowdy-cn-agents/glm`. Node v22.16.0. Command: `glm-acp-agent`. No `Z_AI_API_KEY` and no credentials file (the temp `HOME` was empty).

`initialize` returned protocol 1, `agentInfo` `glm-acp-agent` `1.19.0`. Two auth methods, both for `Z_AI_API_KEY`: id `z-ai-api-key` (run `--setup` or set the variable) and id `z_ai_api_key` of type `env_var`.

`session/new` succeeded. Modes: `default` ("Ask for permission", current), `accept_edits`, `bypass_permissions`. Config options:

- `thought_level`, category `thought_level`, current `max`, choices Minimal, Low, Medium, High, X-High, Max
- `mode`, category `mode`, current `default`, the three modes above
- `model`, category `model`, current `glm-5.4`, choices GLM-5.4, GLM-5.3, GLM-5.3 Flash, GLM-5 Turbo, GLM-4.7

The legacy `models` list had the same five ids, current `glm-5.4`.

`session/prompt` returned `-32603` "No API key found. Set the Z_AI_API_KEY environment variable, or run `glm-acp-agent --setup` to store one." A `session/update` chunk carried the same sentence.

`--help` matches that: `--setup` stores a key. The registry description still names `glm-5.1`, `glm-5-turbo`, `glm-4.7`, and `glm-4.5-air`. This build's handshake did not list `glm-5.1` or `glm-4.5-air`, and it did list `glm-5.4`, `glm-5.3`, and `glm-5.3-flash`. `/usage` is documented in the README as a local quota request to `GET /api/monitor/usage/quota/limit`. Not called.

## Why it is the wrong provider

Z.ai's tool page (`https://docs.z.ai/devpack/tool/others`) limits the plan to named products, including ZCode, Claude Code, Codex, OpenCode, and Pi. This package is not on that list. It is a separate agent that calls the API with a key. Shipping it would be a new, unofficial client.

`zcode-acp` (108 stars) was not installed. It needs the ZCode binary, which was not on `PATH`.

## Open questions

- Whether ZCode ever grows an official ACP command. Not in the ZCode page read on 2026-12-02.
