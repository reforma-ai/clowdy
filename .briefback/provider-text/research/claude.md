# Claude

Versions this pass: `claude` 2.1.312 (`--version`). Adapter unpacked, not installed: `@agentclientprotocol/claude-agent-acp@0.109.0`. Earlier live handshake of adapter 0.107.0 with `claude` 2.1.322 advertised `systemPrompt` and `title` (`.briefback/provider-surfaces/research/session-model-effort.md` §2.2). This machine's CLI is still 2.1.312. No new handshake, no model call.

## Standing instructions

ACP `sessionCapabilities.systemPrompt`. The 0.109.0 capability object is override only (`SYSTEM_PROMPT_CAPABILITY = { mode: { override: {} } }` in `v2/initialize.js`). The parser in `client-system-prompt.js` accepts both modes:

- `append` becomes the Claude Code preset plus the extra text (`{ type: "preset", preset: "claude_code", append }`). Claude's own prompt stays.
- `override` replaces it with the string.
- A string in custom instructions or `_meta.systemPrompt` replaces. An object is preset options.

Clowdy sends `append` (`apps/daemon/src/engine/acp/v2.ts`). That matches the parser, not the advertised object. A later adapter that rejects unadvertised modes would drop it. Resume sends the field again on each process, so it survives `session/resume` and a new process for as long as Clowdy keeps sending it. It does not write the person's files.

CLI, per process, from `claude --help` and `claude -p --help`:

- `--system-prompt` replaces the prompt for that run.
- `--append-system-prompt` adds to the default. Can be repeated.
- `--system-prompt-file` reads a file.
- `--settings` JSON, and `--setting-sources`. The existing recipe uses `--setting-sources user` plus a JSON blob that turns memory and hooks off and excludes `**/CLAUDE.md`.
- `CLAUDE.md` and managed settings are the person's files. Do not use them for a Clowdy-only instruction.

Pick ACP `append` for chats. Pick `--system-prompt` for a recipe, which is what `apps/daemon/src/providers/claude/commitRecipe.ts` already does.

## One-shot

Existing recipe, measured in Spike A2 (`.briefback/git-integration/research/spikes.md`): about 2.1K tokens, about 3s, `claude` 2.1.312, model haiku, effort low.

```
claude -p --output-format json --no-session-persistence --model haiku --effort low \
  --tools "" --strict-mcp-config --disable-slash-commands \
  --setting-sources user \
  --settings '<autoMemoryEnabled false, hooks off, claudeMdExcludes **/CLAUDE.md>' \
  --system-prompt '<text>'
```

Prompt on stdin. Answer is JSON `result`. `is_error` fails the run. Env `MAX_THINKING_TOKENS=0`, and `CLAUDE*` / `ANTHROPIC*` scrubbed. Do not pass `--bare`: the recipe comment says it drops the subscription login.

No local model. Title generation off for this run: the recipe does not start a session, and the CLI title switches below are separate.

## Titles

Source `session-titles.js`: after the first prompt, Claude asks a small model for an `ai-title` (`generateSessionTitle` / `generate_session_title`). The adapter publishes it as `session_info_update`. That is a separate call.

The same file skips or generates on demand when `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` or `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` is set. The adapter still knows how to request a title, so those variables stop the CLI's own traffic and do not by themselves remove the adapter's request. Not re-run live.

Capability `title` is advertised (`v2/initialize.js` has `title: {}`). Clowdy uses that to keep its own title on a new session (`keepTitle` in `conversation.ts`).
