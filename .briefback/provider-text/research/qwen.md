# Qwen

Not on `PATH`. Source and docs read from the npm tarball `@qwen-code/qwen-code@0.29.2`, unpacked under `/tmp`, scripts not run. Earlier unsigned probe: `qwen --acp`, `session/new` returns `-32000` until auth (`.briefback/chinese-agents/research/`, `apps/daemon/src/providers/qwen.ts`). No `--help` this pass, no model call.

## Standing instructions

ACP chunk `acpAgent-HWUDSZ5O.js` advertises `sessionCapabilities` `{ list, resume }` only. `systemPrompt` in that file is a context-usage counter, not a capability.

CLI (`chunk-OV5AJ4GD.js` yargs, and `docs/headless.md` in the package):

- `--system-prompt` overrides the built-in prompt for this run.
- `--append-system-prompt` appends.
- `QWEN.md` and other context files are still appended after `--system-prompt`, unless `--safe-mode` (or `QWEN_CODE_SAFE_MODE`) is set. Safe mode disables context files, hooks, extensions, skills, MCP, custom subagents, permission rules, and memory.
- `--exclude-tools` and `--core-tools` take names.

Those flags are for a process. The ACP server does not take them per session. Writing `~/.qwen` settings would touch the person's config.

Pick the first-message preface for chats. For a one-shot process, `--system-prompt` plus `--safe-mode`.

## One-shot

```
qwen -p "<prompt>" --system-prompt "<text>" --safe-mode \
  --exclude-tools <names> --output-format json --model <model>
```

`--output-format` is `text`, `json`, or `stream-json`. The json format is an array. The last result is `.[-1].result`. `--json-schema` exists. `--approval-mode` is `plan|default|auto-edit|auto|yolo`. `--sandbox` / `-s` exists.

Not a clean recipe. `docs/features/headless.md` in the 0.29.2 package says so:

- JSON output includes `session_id`. `--continue` and `--resume` exist. `general.chatRecording` defaults on and is what makes `--continue` and `--resume` work. No `--no-session` flag was found. A run with recording off was not done.
- `--safe-mode` drops customizations and keeps built-in tools. The same page says `--max-tool-calls 0` stops tool execution and does not remove tool schemas from the request, and that safe mode "is not a text-only mode". `--exclude-tools` takes names. An empty list was not traced.
- Local model: `OPENAI_BASE_URL`, `OPENAI_MODEL`, and a key, as `qwen.ts` already documents for an OpenAI-compatible endpoint. Not run.

## Titles

The ACP chunk registers `setTitleRecordedCallback` and sends `session_info_update` with `customTitle`, plus `qwen/notify/session/title-update` and a `titleSource`. That wiring exists. The function that chooses the title (truncation or a model) was not extracted from the minified chunk. Unchecked, and not run.
