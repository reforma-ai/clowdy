# One-shot text verification

Run 2026-12-03 for CLO-505, on the machine of the owner (macOS arm64). A recipe is possible when no tools are usable, no session is left behind (or the CLI can remove it), none of the person's configuration or instruction files is needed, our instruction is the system prompt, the answer is parseable, it ends within about 30 s and it runs in an empty folder. Each page has the exact argv, the environment and what was seen.

| Provider | Verdict | Evidence | What the recipe code needs beyond today's `Recipe` |
| --- | --- | --- | --- |
| [Pi](pi.md) 1.7.0 | Pass | stand-in server, no real model | A temp `--agent-dir` with `models.json`; the person's own login is not reachable, so the key has to come from `pi auth print-api-key` or the environment and be passed with `--api-key` |
| [OpenCode](opencode.md) 2.4.4 | Pass | stand-in server; hosted free models refused (usage limit) | Per-run environment (`XDG_CONFIG_HOME`, `OPENCODE_DB`, `OPENCODE_DISABLE_*`) and a config with the v2 keys `agents` and `permissions`; the person's login keeps working. 2.x only |
| [Qwen Code](qwen.md) 0.29.2 | Pass, with a credential gap | stand-in server | An exhaustive `--exclude-tools` list and a check that `init.tools` is empty; `--bare` ignores `settings.json` auth, so a login that lives there is not reachable |
| [Kimi Code](kimi.md) 2.8.1 | Pass, with a credential gap | stand-in server | The prompt is an argument (`-p <prompt>`), stdin does not work, which `Recipe.args(instructions)` does not carry; an agent file with `tools: []`; the OAuth login is not reachable in the isolated home |
| [Grok](grok.md) 1.0.98 | Pass | 6 real calls on the owner's login | Isolated `HOME` and `GROK_HOME` with the real login passed by `GROK_AUTH_PATH`, 24 tool names denied one by one (`--tools ''` does not remove tools), read `result` only when `is_error` is false; a session delete after the run |
| [Copilot](copilot.md) 1.0.119 | Pass | 8 real calls, one premium request each | An agent file in an isolated `COPILOT_HOME` (the real login still works), `--available-tools ''`; the agent text is appended to Copilot's own prompt, so the prompt must carry the task too |
| [Hermes](hermes.md) | Pass in the person's own `HERMES_HOME` | 7 real calls | `HERMES_EPHEMERAL_SYSTEM_PROMPT` plus `-t bot_room` (an existing toolset with no tools); a session delete after the run; it starts a gateway that exits by itself; the person's `config.yaml` is still read |
| [Antigravity](antigravity.md) 1.5.22 | Unchecked live, wire-level pass | 9 real calls, all HTTP 503; a stand-in server for the request | A custom agent file under `--add-dir`, the real home (the login does not survive a fake one), a conversation plus a `brain/<id>` folder to remove by hand; a configured MCP server still starts |

Cross-cutting needs of `Recipe`/`TextGeneration` (`apps/daemon/src/providers/generate.ts`): per-run environment and per-run files (an agent file, an isolated home), a prompt as an argument, cleanup of what a run leaves behind, and a way to read a credential for the isolated run without copying the person's login file.

The probe helpers used (a stand-in OpenAI-compatible server, a runner and a request viewer) are in `probe/`.
