# Hermes

Version this pass: Hermes 0.23.6 (`hermes --version`, `--help`, `hermes acp --help`, `hermes chat --help`). Install read in place: `/Users/bionic/.hermes/hermes-agent`. Not modified. ACP `initialize` with `HERMES_HOME` under `/tmp`. `hermes tools --help` with that empty home failed: no dependency environment is committed, and it suggested `hermes pm repair`. Repair was not run. The ACP process still started, using the real install's Python.

`initialize` matches `acp_adapter/server.py` and `.briefback/provider-trial/hermes.md`: agentInfo hermes-agent 0.23.6, `loadSession`, prompt image, `sessionCapabilities` `fork`, `list`, `resume`. No `systemPrompt`. No `title`.

## Standing instructions

`new_session` takes `**kwargs` and does not read an ACP system prompt. There is no `_meta` field for one.

Config `agent.system_prompt` in `config.yaml` is appended after Hermes's own prompt (docs under the install, personality and god mode). That file is the person's, unless `HERMES_HOME` points at another profile (`get_hermes_home` in `hermes_constants.py`). A Clowdy-only `HERMES_HOME` would also move credentials and memory, so it is not a per-session add-on to the person's profile.

CLI:

- `--ignore-user-config` skips `~/.hermes/config.yaml` and still loads `.env` credentials.
- `--ignore-rules` skips `AGENTS.md`, `SOUL.md`, `.cursorrules`, memory, and preloaded skills.
- `--safe-mode` implies both, plus plugins and MCP off.

None of those injects a prompt. They only drop files.

Pick the first-message preface for chats.

## One-shot

```
hermes -z "<prompt>" --safe-mode --model <model> --provider <provider>
```

`-z` / `--oneshot` prints the final text and bypasses approvals. `hermes chat -q` with `--oneshot` / `-Q` and `--format text|stream-json` is the same idea. `--model`, `--provider`, and `--reasoning` exist.

The oneshot implementation still loads tools. `--toolsets` is a comma list. An empty value normalizes to `None`, which means the defaults, not zero tools. No flag was found that both drops every tool and replaces the system prompt.

`--safe-mode` is the isolation flag for the person's files. It is not a recipe. A title call still runs unless `auxiliary.title_generation.enabled` is false (`wait_for_title_upgrades` in the oneshot path). That key lives in the profile config.

## Titles

`agent/title_generator.py` and the trial: an instant derived title, the first 48 characters (`MAX_DERIVED_TITLE_CHARS`), then a separate auxiliary call (`title_generation`, thinking off, JSON). ACP pushes `session_info_update` through `agent._on_session_title` (`gateway_session_meta.py`). `/title` sends the same update.

`auxiliary.title_generation.enabled` defaults true. `model_upgrade_enabled` can skip the model call and keep the truncation. Both are the person's config. No ACP or CLI flag turns this off for one session.
