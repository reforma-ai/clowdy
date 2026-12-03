# Codex

Versions this pass: `codex-cli` 0.171.0 (`codex --version`, `codex --help`, `codex exec --help`). Adapter unpacked, not installed: `@agentclientprotocol/codex-acp@2.8.0`. Earlier handshake of adapter 2.6.0 with codex 0.166.0 also listed `systemPrompt` and `title` (`.briefback/provider-surfaces/research/session-model-effort.md`). No model call.

## Standing instructions

ACP `sessionCapabilities.systemPrompt`, append only. In `dist/index.js`, a mode other than `append` is rejected. The client text is concatenated after the baseline developer instructions (AIR custom instructions, or `developer_instructions` from config). So it appends. It does not replace the agent's own prompt.

On resume, a changed prompt rewrites an idle persisted thread. A new process has no in-memory previous prompt, so it applies the text again. Clowdy sends it on each process. Nothing is written into the person's config by that field.

CLI, per process (`codex exec --help`):

- `-c model_instructions_file="<path>"` replaces the built-in instructions. The existing recipe writes that file under Clowdy's data dir, not under the person's config.
- `--ignore-user-config` skips the user config file. Auth still uses `CODEX_HOME`.
- `--ignore-rules` skips `AGENTS.md` and rules.
- `AGENTS.md` and `~/.codex/config.toml` are the person's. Do not use them for a Clowdy-only instruction.

Pick ACP append for chats. Pick `model_instructions_file` for a recipe.

## One-shot

Existing recipe, Spike A: about 6.3K tokens, about 4s, codex-cli 0.171.0, model `gpt-6-luna`, reasoning low.

```
codex exec --ephemeral --skip-git-repo-check -s read-only \
  --ignore-user-config --ignore-rules \
  -m gpt-6-luna -c model_reasoning_effort=low \
  -c 'features.*=false' \
  -c model_instructions_file=<path> \
  --json -
```

Prompt on stdin. `--ephemeral` does not persist the thread. `--trust` persists even with `--ephemeral`, so the recipe does not pass it. Output is JSON lines.

Local models: `codex exec --help` includes `--oss` and `--local-provider lmstudio|ollama`. That is a different command from the current recipe, which pins `gpt-6-luna`. Not run. `--output-schema` exists for a JSON schema.

There is no flag in `exec --help` whose name is "disable title generation". `--ephemeral` means there is no thread to rename.

## Titles

`TitleGenerator.ts` in the 2.8.0 adapter: after the first turn, a separate ephemeral thread (`threadStart({ ephemeral: true })` plus `runTurn`) uses model `gpt-5.6-luna` and a JSON schema `{ title }`. The system prompt asks for 3–7 words. The name is written with `threadSetName` and echoed as `thread/name/updated`, which the adapter publishes as `session_info_update`.

That is an extra model call. Clowdy waits up to 10 seconds for it (`AcpSession.linger`). The title model (`gpt-5.6-luna`) is not the recipe model (`gpt-6-luna`).

`~/.codex` was being written throughout this pass (session sqlite, logs, shell snapshots). That matches a Codex already running. These `--help` commands did not start a session.
