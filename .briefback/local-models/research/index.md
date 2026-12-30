# Local models through one agent

Research only. Measured 2026-12-02 in a throwaway directory under `/tmp/clowdy-lm-probe`. Nothing was installed globally, and no model was downloaded. Ollama, LM Studio and llama.cpp were not running on this machine.

## Question

What does Clowdy have to do so a person's own local model (Ollama, LM Studio, or a llama.cpp server) works as well as Claude Code and Codex, through one agent, and which agent should that be?

## Recommendation

Use **OpenCode 2** (`opencode acp` from `@opencode/cli`, measured at 2.4.3). Keep **Pi** (`pi-acp` 0.0.35 driving `pi` 1.7.0) as the fallback.

OpenCode 2 is the one that can do the two things a person notices first. With `permissions` set to `ask` on the `shell` action, it sends `session/request_permission` for a shell command, with Allow once, Always allow and Reject, and Clowdy already turns a `kind: "execute"` call into an approval card. During a running prompt, `_session/steering` returned `{outcome: "injected"}`. The same process lists only the local model when hosted providers are disabled, and the config arrives in `OPENCODE_CONFIG_CONTENT`, so the person's own `opencode.json` stays untouched.

Pi fills the context ring from its own token count and exposes thinking levels. It never asked before `bash`. Its own docs, and Clowdy's provider, say it runs tools without approval. That gap is in the agent. `CLO-469` already integrated this same pair (`pi` 1.7.0, `pi-acp` 0.0.35) and saw the same limit on a mock.

The biggest risk is compaction, not the ring. OpenCode asks the server for `stream_options.include_usage`. When the stream's last chunk carries usage, ACP reports it: this probe's `inputTokens` 12, `outputTokens` 5, `totalTokens` 17, then `usage_update` `used` 17, `size` 8192 (the `limit.context` we set), `cost` 0 USD. An earlier zero was the fake server omitting that chunk. A server that ignores `include_usage` still leaves the ring empty. `/compact` then sent `_meta["opencode/compaction"]` `started` and `failed`, error `compaction.failed`: "Compaction summary did not match the required template". Clowdy's v1 mapper does not read that meta, so the turn looks finished. A local model that misses the template fails the same way, and the window will not say so until something surfaces that meta. Pi is the fallback if that is the normal result.

Do not build this on the OpenCode Clowdy installs today. That package is `opencode-ai` 1.x (measured 1.19.6). It has no steering advertisement, its command list has no `compact`, and `OPENCODE_DISABLE_FREE_MODELS` did not remove the hosted `opencode/*-free` models. This machine already has OpenCode data under `~/.local/share/opencode`, and `existingOpenCodeState()` in `apps/daemon/src/providers/opencode.ts` then refuses the install.

## Topic pages

- [checklist.md](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/local-models/research/checklist.md) — what Claude Code and Codex show in Clowdy, what an ACP agent has to send, and what OpenCode 2 and Pi actually did
- [measurements.md](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/local-models/research/measurements.md) — the commands and the trimmed output
- [configuration.md](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/local-models/research/configuration.md) — detecting a local server and handing the chosen model over at launch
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

## Earlier research

Read after the first probe, once the parent pointed at these notes, and checked against the current tree where a fact is used below. The usage and `/compact` lines were then run again. OMP is not a candidate. It is still registered in `apps/daemon/src/providers/builtin.ts`. The parent says it is being removed.

Confirmed from [research in Git](https://github.com/reforma-ai/clowdy/tree/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-capabilities/research) (`CLO-463`, docs fetched the same day, no binary then):

- OpenCode's ACP mode is a persona (`build` / `plan`), not a permission preset. Do not map it with `modePermissions`. The live session offered those two values and nothing else.
- Permission options are `allow_once`, `allow_always`, `reject_once`. Seen on both 1.19.6 (`bash`) and 2.4.3 (`shell`).
- `session/fork` is a whole-session copy. The docs say it does not take a message id. A call that stuffed a missing id into `_meta.jetbrains.air.fork` still returned a new session id. v1 `noFork` is still the right refusal. `fork: true` would show Fork and then fail.
- `session_info_update.title` is how OpenCode renames, and `chatTitle` is what makes Clowdy keep it. A title `pong` arrived during the turn. The provider still has no such setting.
- Do not set `elicitation`. `session.ts` still accepts only a form whose schema has `clowdy_answer`. The probe did not advertise elicitation. The `question` tool then became an ordinary permission request. That does not contradict the doc's `elicitation/create` path, and it does not make a choice card.
- Children are `_meta["opencode/child-session"]` on the parent update, not ACP v2. The handshake advertised `opencode/child-session-updates`. No child was started.
- `/compact` is a real command, and a client that does not advertise session compaction gets a marker under `_meta["opencode/compaction"]`. A second probe, with usage on the stream, recorded `started` then `failed`. The first write-up dropped `_meta` and called those updates empty. That was wrong.

Corrected:

- `opencode.md` and [inventory.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-parity/research/inventory.md) describe `opencode.ts` as a launch spec with no `models`. The file now has `openCodeModels` (`opencode models`) and `managedNpm` for `opencode-ai`. `CLO-463` later added model discovery. The parity inventory was not updated.
- The same OpenCode page says prompt `usage` and `usage_update` (`used`, `size`, USD `cost`). The first probe reported zeros and no update because the fake stream never sent `usage`, even though OpenCode set `stream_options.include_usage`. With usage on the last chunk, the doc holds.
- [research in Git](https://github.com/reforma-ai/clowdy/tree/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-surfaces/research) (2026-11-18) says a chat has no model or effort. The desktop now reads `model.efforts` (`modelSelection.ts`). That snapshot is not the current picker.
- [pi.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/antigravity-pi/research/pi.md) says no Pi adapter was installed or ranked. `CLO-469` has since pinned `pi-acp` 0.0.35, and this probe ran that pin. The README limits it named are still true: MCP servers are stored and unused, and tools run without an ACP permission request.

Extended, not in those notes: v2 versus the `opencode-ai` 1.x line Clowdy installs, `OPENCODE_CONFIG_CONTENT` for one local model, steering (`injected`), `shell` as the v2 permission action, and the compaction template failure on a two-message session. `CLO-431` says keep the existing OpenCode registration and verify it. This is that registration pointed at a local base URL, not a second provider. Install and update stay with `CLO-430`.

## Open questions

- The compaction template body. The error string is in the OpenCode 2 binary; the required summary shape was not next to it. The failure is now confirmed on a clean `/compact`, not only on the question-tool loop.
- Whether `session/fork` copies history, and whether a message id can choose the cut. A fork with a missing id still returned a new session id, so the JetBrains `_meta` is not required and was not honored as a cut point.
- Whether OpenCode's `question` tool can return the chosen option to the model after Clowdy allows the permission. Allowing it made the stand-in model call `question` again, and the turn then died in compaction. The permission options were Allow once / Always allow / Reject, not the choices inside the tool.
- Whether a reasoning model makes OpenCode advertise `thought_level`. The probe set `reasoning.supported` to false.
- `OPENCODE_DB` and `OPENCODE_CONFIG_DIR` are names in the v2 binary. Only `OPENCODE_CONFIG_CONTENT` plus a private `HOME` and `XDG_*` were run.
- A real Ollama, LM Studio, or llama.cpp server. Nothing answered on `127.0.0.1:11434`, `:1234`, or `:8080`.

## Coverage

ACP was driven by hand over stdio against a fake OpenAI-compatible server. Protocol version sent and answered was 1. No image bytes were sent. No stdio MCP server was attached, so Clowdy's `ask_user` tool was not exercised. Pi's `mcpServers` field is stored on the session object in `pi-acp` 0.0.35 and has no other use in that bundle. The person's `~/.config/opencode` and `~/.local/share/opencode` were not modified (their ages were hours to weeks, not minutes). `~/.pi` does not exist.
