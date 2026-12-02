# Claude Code, Codex, and Cursor

## Summary

Claude Code `2.1.312` and Codex `0.171.0` are installed. Their modules already declare models, accounts, permissions, compact, and fork. This pass did not open a session for either. Cursor `2026.12.02-5c6ebdc` was handshaked: ACP 1, 49 model families, modes `agent` / `plan` / `ask`, no fork capability.

## Versions

Login `PATH` from `zsh -ilc`, then `--version`, exit 0, on 2026-12-02:

| Program | Path | Output |
| --- | --- | --- |
| `claude` | `/Users/bionic/.local/bin/claude` | `2.1.312 (Claude Code)` |
| `codex` | `/Users/bionic/.local/bin/codex` | `codex-cli 0.171.0` |
| `cursor-agent` | `/Users/bionic/.local/bin/cursor-agent` | `2026.12.02-5c6ebdc` |
| `agent` | `/Users/bionic/.local/bin/agent` | `2026.12.02-5c6ebdc` |

The registry uses `cursor-agent` first. Both Cursor binaries printed the same version.

Pins in the modules, not re-fetched this pass: `@agentclientprotocol/claude-agent-acp@0.109.0`, `@agentclientprotocol/codex-acp@2.8.0`. Codex's comment says the sub-agent keys are for Codex `0.145` and newer. The installed CLI is `0.171.0`. The keys were not sent to a live adapter. Codex `fork: true` is still marked in the module as not checked against the adapter.

## Cursor probe

No prompt. Protocol version sent: 1. Client meta: `parameterizedModelPicker: true`. Filesystem and terminal capabilities off.

1. Real environment, `initialize` and `cursor/list_available_models` only. No `session/new`.
2. `CURSOR_CONFIG_DIR` set to an empty temp directory, then `initialize` and `session/new` with cwd `/tmp/clowdy-provider-research/empty`. The temp directory was deleted. The user's Cursor config directory was not the cwd of that call.

`initialize` result:

- `protocolVersion`: 1
- No `agentInfo` in the result
- Auth method id `cursor_login`, name `Cursor Login`
- `loadSession`: true
- MCP `http` and `sse`: true
- `promptCapabilities`: `image` true, `audio` false, `embeddedContext` false
- `sessionCapabilities`: `list` only. No `fork`, `resume`, `title`, `systemPrompt`, or `additionalDirectories`

`cursor/list_available_models`: 49 families. First ids `default`, `grok-4.7`, `grok-4.6`, `composer-2.5`, `claude-opus-5-5`. No option used category `mode`. Effort options are category `thought_level` with ids `reasoning_effort`, `effort`, `thinking`, or `reasoning`, and different value sets per family (`thinking` is `false`/`true`). That matches `parseCursorFamilies` in `providers/cursor/models.ts`. The catalog path is already implemented.

Isolated `session/new`:

- `modes.currentModeId`: `agent`
- available mode ids and the category-`mode` option values: `agent`, `plan`, `ask`
- also a category-`model` option, current `default`, 49 choices
- no `thought_level` option on that initial snapshot (the current model was `default`)

So Cursor's working mode is a config option Clowdy could set. It is not evidence for the four presets. `plan` is the same kind of mode Claude's module leaves out. `ask` is a poor name to reuse for Clowdy's `ask` preset until a prompt shows that Cursor Ask mode asks before commands rather than switching to a question-only agent. The probe sent no prompt, so that behavior is unknown.

Images already work: `promptCapabilities.image` is true and v1 reads it. Fork must stay off: the capability is absent, and the agent is v1. Account, models, and runnable login are already in `providers/cursor/`.

## Claude Code and Codex

No new gap that a spec field would fill showed up from versions alone. Remaining items already written on the modules:

- Codex fork was enabled without a live check (`providers/codex/index.ts`).
- Prompt-cache numbers are dated owner figures (1 hour, 30 minutes), not a measurement here.
- The daemon guide says Claude and Codex setting keys were not run against a live adapter.

Those are verification debts, not missing doors. They were not re-run: a session would write vendor state and, for a prompt, spend a model call. This task's live checks stayed on `initialize` and model listing.

## What was not checked

- `claude-agent-acp` and `codex-acp` handshakes.
- Cursor mode `ask` against a real tool prompt.
- Whether Cursor `session/load` works. `loadSession` is true and `resume` is absent, which is the path v1 already prefers.
- Windows and Linux. Cursor isolation is darwin-only in the spec.

## Sources

- The four `--version` runs above
- The two ACP calls described above
- `apps/daemon/src/providers/claude/index.ts`, `codex/index.ts`, `cursor/index.ts`, `cursor/models.ts`
