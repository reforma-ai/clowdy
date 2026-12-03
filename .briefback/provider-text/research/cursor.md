# Cursor

Version this pass: `cursor-agent` 2026.12.02-5c6ebdc (`--version`, `--help`, `cursor-agent acp --help`). ACP `initialize` and `session/new` with `CURSOR_CONFIG_DIR`, `CURSOR_DATA_DIR`, and `HOME` under `/tmp`, and secrets stripped from the environment. Same version as `.briefback/provider-capabilities/research/installed-three.md` (2026-12-02). No prompt.

## Standing instructions

`initialize` returned protocol 1, no `agentInfo`, auth method `cursor_login`, `loadSession`, MCP http and sse, prompt image only, `sessionCapabilities` `list` only. No `systemPrompt`, no `title`, no `resume`.

`session/new` returned `-32000` Authentication required, with the text to run `agent login` and then `authenticate` method `cursor_login`. No login was started.

`cursor-agent --help` has no `--system-prompt`, no append flag, and no settings flag that injects instructions. Modes are `plan` and `ask`. `ask` is read-only questions.

The person's `cli-config.json` and project rules are files. The recipe already uses a private `CURSOR_CONFIG_DIR` so it does not write those. That private file holds deny rules, not a system prompt.

Pick the first-message preface for chats. There is no other per-session channel.

## One-shot

Existing runner in `apps/daemon/src/providers/cursor/generate.ts`, not a process `Recipe`:

```
cursor-agent --print --trust --mode ask --sandbox enabled --output-format json
```

Private `CURSOR_CONFIG_DIR` and `CURSOR_DATA_DIR`. `cli-config.json` denies Mcp, Shell, Write, WebFetch, WebSearch. `--help` says `--print` still "has access to all tools". The deny rules stop calls. They do not stop MCP servers from starting. Instructions have to sit in the prompt. Output is JSON. Not a local model. No flag to turn title generation off, and this path is not an ACP session.

## Titles

Capability `title` is absent, so Clowdy will not send `session/set_title`. Whether a signed-in Cursor session emits `session_info_update` was not checked. The earlier probe of this same build also sent no prompt.
