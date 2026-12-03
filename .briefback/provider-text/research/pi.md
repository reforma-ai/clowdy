# Pi

Not on `PATH`. Packages read, scripts not run: `pi-acp@0.0.35` (`dist/index.js`) and `@earendil-works/pi-coding-agent@1.7.0` (`docs/cli.md`, `docs/models.md`, `dist/cli/args.d.ts`). No `--help`, no process started. The daemon launches `pi-acp` and sets `PI_ACP_PI_COMMAND` (`apps/daemon/src/providers/pi.ts`).

## Standing instructions

`pi-acp` `initialize`: protocol 1, `loadSession`, prompt image (embeddedContext only if `PI_ACP_ENABLE_EMBEDDED_CONTEXT`), `sessionCapabilities` `list` and `delete` only. No `systemPrompt`, no `title`, no `resume`. `newSession` requires an absolute cwd and at least one model, or it returns auth required.

The adapter spawns `pi --mode rpc --no-themes`, plus `--session <path>` when it has one. It passes the process environment through. It does not pass `--system-prompt`, `--append-system-prompt`, or `--no-context-files`.

CLI docs (1.7.0), for a process the adapter does not start:

- `--system-prompt <text|path>` replaces the default prompt.
- `--append-system-prompt` can be repeated and appends.
- `--agent-dir` replaces `~/.pi/agent` (it overrides `PI_CODING_AGENT_DIR`) for settings, auth, models, and sessions.
- Context files are `AGENTS.md` and `CLAUDE.md`. `--no-context-files` skips them. `--no-approve` ignores trust-gated project resources.

There is no way to pass the append flag through `pi-acp` 0.0.35 without changing the adapter or wrapping `PI_ACP_PI_COMMAND` in a script. A wrapper would be a new file Clowdy owns, not a write into `~/.pi`.

Pick the first-message preface for chats until the adapter grows a flag.

## One-shot

From `docs/cli.md` 1.7.0. Not executed.

```
pi --print --no-session --no-tools --no-extensions --no-skills \
  --no-prompt-templates --no-context-files --no-mcp --no-approve \
  --system-prompt "<text>" --agent-dir <empty temp dir> \
  --mode json --provider ollama --model <id> --api-key ollama
```

`--print` / `-p` writes the final text and exits. `--mode json` writes JSONL and exits. `--mode rpc` is the long-running mode the adapter uses. Piped stdin is prepended to the first prompt. Message arguments are the prompt. `--no-session` keeps the session in memory. `--no-tools` disables built-in, extension, custom, and MCP tools. `--provider`, `--model`, and `--api-key` are not saved. `--thinking` exists. `-n` / `--name` sets a session name.

Local model: `docs/models.md` says a `models.json` provider `ollama` (or `lmstudio`) with `baseUrl` `http://localhost:11434/v1`, `api` `openai-completions`, and a dummy `apiKey`. The same page mentions llama.cpp. Put that `models.json` in the temp `--agent-dir` and the person's `~/.pi` is not read.

This is the command to turn into a `Recipe` when someone runs it once against a local model. Until then it is docs.

ACP truncation does not need a switch. The print path is not an ACP session, so it does not publish a title.

## Titles

`pi-acp` `promptToSessionTitle` truncates the first user text to 80 characters and `publishTitle` sends it. It also reads a stored session name. No model call. Capability `title` is not advertised, so Clowdy will not send `session/set_title`, and Pi will still publish the truncation.
