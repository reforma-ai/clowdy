# Provider text: instructions and one-shot

Research for CLO-501, 2026-12-02. No product code changed. No sign-in, no model call, no prompt sent to a hosted model. Pages: one per provider.

Clowdy today sends its system prompt as ACP `systemPrompt` when the agent advertises it (Claude, Codex), as `_meta.antigravity.systemPrompt.append` for Antigravity, and otherwise as text in front of the first message. A resumed session does not get that preface again (`prefaceOf` in `apps/daemon/src/engine/acp/conversation.ts`).

## Table

| Provider | Standing instructions, pick | One-shot recipe now | Titles |
| --- | --- | --- | --- |
| Claude | ACP `systemPrompt` **append**. Adapter 0.109.0 advertises only override, and its parser still accepts append. | Yes. Existing recipe. `--system-prompt` replaces. | Separate small-model call. Switch: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` or `CLAUDE_CODE_DISABLE_TERMINAL_TITLE`. |
| Codex | ACP `systemPrompt` **append** only. Override is rejected. Added after the agent's developer instructions. | Yes. Existing recipe. `model_instructions_file` replaces built-in instructions. `--oss` can point at Ollama or LM Studio; that path was not run. | Separate call, model `gpt-5.6-luna`, ephemeral thread. |
| Cursor | No session field, no CLI flag. Preface. | Yes, the existing print runner. Deny rules, not an empty tool list. Instructions go in the prompt. | Capability absent. A signed-in turn was not run. |
| Kimi | No session field, no CLI flag. Preface. `KIMI_CODE_HOME` moves the whole data dir, including login. | No. `-p` prints, and nothing turns tools off or replaces the prompt. | Separate HTTP call (`fetchChatTitle`) for the OAuth Kimi provider. `autoSessionTitle` in config. |
| Qwen | No session field. Preface for chats. CLI `--append-system-prompt` is per process, not per ACP session. | No. `-p` and `--system-prompt` exist. `--safe-mode` keeps built-in tools, and the JSON still has a session id. | `session_info_update` is wired. Who writes the title was not extracted. |
| OpenCode | `OPENCODE_CONFIG_CONTENT`, `instructions` as a temp-file path (additional text). `agent.*.prompt` replaces that agent's prompt. | Not yet. `opencode run` is documented. Isolation flags were not in the page fetched, and `--help` was not run. | Hidden title agent, a model call. `agent.title.disable` is in the schema. Not run. |
| Antigravity | `_meta.antigravity.systemPrompt.append` on new, resume, and load. Standard field ignored. | No. `--print` and JSON exist. No system-prompt flag. | `session_info_update` after the first message. The title follows the instruction text. Separate-call cost not isolated. Chat-title setting exists, default off, and the agent still emits a title. |
| Copilot | No session field. Preface. | Not checked. CLI not on PATH, native package not downloaded. | Truncation of the first message (trial). Not described as a model call. |
| Grok | `_meta.rules` appends. `_meta.systemPromptOverride` replaces. Prefer `rules`. Not sent live. | Not yet. `-p` plus override and `--output-format json` exist. Empty tool list and "no session" were not run. No local model. | `session_info_update` exists in the binary. No `title_generation` string. A turn was not run. |
| Hermes | No session field. Preface. `agent.system_prompt` in config appends, and that file is the person's unless `HERMES_HOME` moves the profile. | No. `-z` and `--safe-mode` still load default tools. | Instant 48-character truncation, then a small-model call. Config can skip the call. |
| Pi | No session field. pi-acp does not pass a prompt flag. Preface until the adapter grows one. | Yes, on paper. `--print --no-session --no-tools --system-prompt` plus a temp `--agent-dir`. Not executed. Best local-model candidate. | Truncation to 80 characters. No model call. |

## Recommendation

Keep the three recipes that already exist: Claude, Codex, Cursor. Add Pi when a local model has to do commit messages, pull request text, or chat titles. Its 1.7.0 docs are the only set that names no tools, no session, no context files, a replaced system prompt, and Ollama or LM Studio together. The binary is not installed here, so that command is unchecked.

Do not add a recipe yet for Kimi, Qwen, OpenCode, Antigravity, Copilot, Grok, or Hermes. Qwen's own headless docs say `--safe-mode` keeps built-in tools and is not a text-only mode, and the JSON still carries a session id. Grok has `-p` and a system-prompt override, no confirmed empty tool list, and no local model. OpenCode's `opencode run` is the right shape and the flags were not read.

For the chat system prompt, keep what already works: Claude append, Codex append, Antigravity `_meta` append resent on every session request. Use OpenCode's `OPENCODE_CONFIG_CONTENT` `instructions` path rather than the first-message preface, because a resume drops the preface. For Grok, send `_meta.rules` the same way once a signed-in session confirms it. Leave Cursor, Kimi, Qwen, Copilot, Hermes, and Pi on the preface. None of them offers a per-session channel that leaves the person's files alone.

## What this rests on

Commands this pass: `claude`, `codex`, `cursor-agent`, `agy`, `grok`, and `hermes` `--version` and `--help` (and the exec or acp help where it exists). ACP `initialize` for Antigravity, Cursor, Hermes, and Grok, each with home and data dirs under `/tmp`. Cursor `session/new` returned authentication required. No prompt followed.

Package source, unpacked and not installed: `@agentclientprotocol/claude-agent-acp@0.109.0`, `@agentclientprotocol/codex-acp@2.8.0`, `@moonshot-ai/kimi-code@2.8.1`, `@qwen-code/qwen-code@0.29.2`, `pi-acp@0.0.35`, `@earendil-works/pi-coding-agent@1.7.0`. Hermes source read in place at `~/.hermes/hermes-agent` (not modified).

Docs fetched, not executed: OpenCode config schema `https://opencode.ai/config.json`, plus the instructions, agents, CLI, and ACP pages. Grok's append versus replace wording is from strings in the installed `grok` 1.0.98 binary.

Earlier records, not redone: `.briefback/provider-trial/` (Antigravity, Copilot, Hermes), `.briefback/provider-capabilities/research/` (installed three, Grok, OpenCode), `.briefback/provider-surfaces/research/session-model-effort.md`, `.briefback/git-integration/research/spikes.md` (Spike A, A2), `.briefback/chinese-agents/research/` (Kimi, Qwen).

## Not checked

OpenCode and Copilot one-shot flags. Both CLIs are absent from `PATH`. Their npm packages are native stubs (`@opencode/cli-darwin-arm64` about 232 MB unpacked, `@github/copilot-darwin-arm64` about 221 MB). Those tarballs were not downloaded, and their install scripts were not run.

Anything that needs a signed-in turn: Grok `_meta` on `session/new` and resume, Grok and Cursor titles, whether `agy --print` saves a conversation, whether Qwen can record nothing, whether Kimi's agent file replaces the prompt.

`~/.codex` kept changing during this pass (session databases, logs, shell snapshots). That matches a Codex already in use. No new top-level directory appeared under `$HOME` from these commands. `.qwen`, `.kimi`, `.opencode` were absent before and after. `~/opencode-leftovers-20261202` was not touched.
