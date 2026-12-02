# Local models through one agent

Research only. Measured 2026-12-02 in a throwaway directory under `/tmp/clowdy-lm-probe`. Nothing was installed globally, and no model was downloaded. Ollama, LM Studio and llama.cpp were not running on this machine.

## Question

What does Clowdy have to do so a person's own local model (Ollama, LM Studio, or a llama.cpp server) works as well as Claude Code and Codex, through one agent, and which agent should that be?

## Recommendation

Use **OpenCode 2** (`opencode acp` from `@opencode/cli`, measured at 2.4.3). Keep **Pi** (`pi-acp` 0.0.35 driving `pi` 1.7.0) as the fallback.

OpenCode 2 is the one that can do the two things a person notices first. With `permissions` set to `ask` on the `shell` action, it sends `session/request_permission` for a shell command, with Allow once, Always allow and Reject, and Clowdy already turns a `kind: "execute"` call into an approval card. During a running prompt, `_session/steering` returned `{outcome: "injected"}`. The same process lists only the local model when hosted providers are disabled, and the config arrives in `OPENCODE_CONFIG_CONTENT`, so the person's own `opencode.json` stays untouched.

Pi already fills the context ring (`usage_update` with `used` and `size`) and exposes thinking levels. It never asked before `bash`. Its own docs, and Clowdy's provider, say it runs tools without approval. That gap is in the agent, not in a missing Clowdy flag.

The biggest risk is OpenCode's context. Every prompt came back with token counts of zero, and there was no `usage_update`, so the ring stays empty. A compaction it attempted failed with `compaction.failed`: "Compaction summary did not match the required template" when the stand-in model answered `pong`. A local model that misses that template will fail compaction the same way. Pi is the fallback if that trial fails and the ring matters more than approval cards.

Do not build this on the OpenCode Clowdy installs today. That package is `opencode-ai` 1.x (measured 1.19.6). It has no steering advertisement, its command list has no `compact`, and `OPENCODE_DISABLE_FREE_MODELS` did not remove the hosted `opencode/*-free` models. This machine already has OpenCode data under `~/.local/share/opencode`, and `existingOpenCodeState()` in `apps/daemon/src/providers/opencode.ts` then refuses the install.

## Topic pages

- [checklist.md](checklist.md) — what Claude Code and Codex show in Clowdy, what an ACP agent has to send, and what OpenCode 2 and Pi actually did
- [measurements.md](measurements.md) — the commands and the trimmed output
- [configuration.md](configuration.md) — detecting a local server and handing the chosen model over at launch
- [plan.md](plan.md) — build order, size, and the check for each stage

## Important files

- `apps/daemon/src/providers/claude/index.ts` — v2, `/compact`, fork, elicitation, mode presets, chat titles. Native `AskUserQuestion` is disallowed; questions go through Clowdy.
- `apps/daemon/src/providers/codex/index.ts` — v2, `/compact`, fork (on, not yet checked against the pin), elicitation, mode presets, steering
- `apps/daemon/src/providers/opencode.ts` — `opencode acp`, model list only, install pinned to `opencode-ai`
- `apps/daemon/src/providers/pi.ts` and `pi-models.ts` — `pi-acp@0.0.35`, `/compact`, one preset that does not ask, thinking column parsed and then dropped
- `apps/daemon/src/engine/acp/v1.ts` — the protocol both candidates speak. `fork()` always rejects (`noFork`). Cancel is a `session/cancel` notification.
- `apps/daemon/src/engine/acp/conversation.ts` — model, then `thought_level`, then `mode`
- `apps/daemon/src/engine/acp/mapper-core.ts` — `Gauges` draws the ring only from a finite `used` and `size`
- `apps/daemon/src/providers/permissions.ts` — an agent with no `permissions` gets ask/full, default full, which auto-allows requests that do arrive
- `apps/desktop/src/renderer/features/chats/modelSelection.ts` — the reasoning slider reads `model.efforts` from the catalog

## Open questions

- The compaction template body. The error string is in the OpenCode 2 binary; the required summary shape was not next to it.
- Whether `session/fork` copies history, and whether a message id can choose the cut. A fork with a missing id still returned a new session id, so the JetBrains `_meta` is not required and was not honored as a cut point.
- Whether OpenCode's `question` tool can return the chosen option to the model after Clowdy allows the permission. Allowing it made the stand-in model call `question` again, and the turn then died in compaction. The permission options were Allow once / Always allow / Reject, not the choices inside the tool.
- Whether a reasoning model makes OpenCode advertise `thought_level`. The probe set `reasoning.supported` to false.
- `OPENCODE_DB` and `OPENCODE_CONFIG_DIR` are names in the v2 binary. Only `OPENCODE_CONFIG_CONTENT` plus a private `HOME` and `XDG_*` were run.
- A real Ollama, LM Studio, or llama.cpp server. Nothing answered on `127.0.0.1:11434`, `:1234`, or `:8080`.

## Coverage

ACP was driven by hand over stdio against a fake OpenAI-compatible server. Protocol version sent and answered was 1. No image bytes were sent. No stdio MCP server was attached, so Clowdy's `ask_user` tool was not exercised. Pi's `mcpServers` field is stored on the session object in `pi-acp` 0.0.35 and has no other use in that bundle. The person's `~/.config/opencode` and `~/.local/share/opencode` were not modified (their ages were hours to weeks, not minutes). `~/.pi` does not exist.
