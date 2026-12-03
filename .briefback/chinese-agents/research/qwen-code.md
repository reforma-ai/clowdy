# Qwen Code

## Summary

Alibaba's CLI, and the native client for the Alibaba Coding Plan. ACP starts. Without a configured model it stops at `session/new`. The handshake's only auth method is an OpenAI API key. The coding plan is a TUI `/auth` choice or a `settings.json` entry, and `qwen auth` is marked removed.

## Measured

Installed `@qwen-code/qwen-code@0.29.2` under `/tmp/clowdy-cn-agents/qwen`. Node v22.16.0. Command from the registry: `qwen --acp --experimental-skills`. No keys in the environment.

`initialize` returned protocol 1, `agentInfo` `qwen-code` / `Qwen Code` / `0.29.2`.

Auth methods: one, id `openai`, name "Use OpenAI API key", description "Requires setting the `OPENAI_API_KEY` environment variable", `_meta.args` `["--auth-type=openai"]`.

Capabilities included `loadSession`, prompt image, audio, and embedded context, and session `list` and `resume`.

`session/new` returned `-32000` "Authentication required: Use /auth to sign in or configure a model first." No models, no modes, no prompt.

`qwen --help` lists `qwen auth` as "Configure authentication (removed)". `qwen auth --help` prints that same removed command and does not offer a coding-plan flag. The same `--help` still lists `--auth-type` choices `openai`, `openai-responses`, `anthropic`, `qwen-oauth`, `qwen-subscription`, `gemini`, and `vertex-ai`. This probe did not start the process with `--auth-type=qwen-subscription`. The handshake, with no flag and no settings file, advertised only `openai`.

## Docs, not run

Installed `bundled/qc-helper/docs/configuration/auth.md`, Option 3: in the TUI, `/auth`, then Alibaba ModelStudio, then Coding Plan, then the region and an `sk-sp-` key. Headless setup is `BAILIAN_CODING_PLAN_API_KEY`, `OPENAI_BASE_URL` (`https://coding.dashscope.aliyuncs.com/v1` or `https://coding-intl.dashscope.aliyuncs.com/v1`), and `OPENAI_MODEL`. The same page says `qwen auth coding-plan` was removed.

`/stats` (alias `/usage` in `docs/features/commands.md`) is session token statistics, not the plan's request quota. The plan page says usage is on the Coding Plan page in the console.

The README in the repo says Qwen OAuth ended on 2026-04-15.

## Constraints

An unconfigured ACP process does not advertise the coding plan. A provider that only reads `initialize` auth methods will offer an OpenAI key and miss the plan. The plan key lives in Qwen's settings, which this probe did not create.

## Open questions

- `session/new` options after a coding-plan `settings.json` is present, with no model call.
- Whether `/stats` or any file exposes the 5-hour plan counter. Not found in the pages read.
