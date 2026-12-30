# Build order

Research implied this sequence. It is not a committed plan, and it does not start until the grill on `CLO-490`. Each stage is shippable on its own. The last one is the only one that can say the local model works as well as Claude Code and Codex, and it needs a server and a model the owner installs.

## 1. Detect the server and list models — small

A daemon probe for Ollama `:11434/api/tags`, LM Studio `:1234/v1/models`, llama.cpp `:8080/v1/models`, plus a typed base URL. No install of those servers.

Check: point it at the fake server from [measurements.md](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/local-models/research/measurements.md) on each path shape. The list is `fake-local` and nothing else. A closed port is "not running".

## 2. Launch OpenCode 2 on that model — medium

`@opencode/cli` rather than `opencode-ai`. `opencode acp` with `OPENCODE_CONFIG_CONTENT`, `disabled_providers`, and the permission table in [configuration.md](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/local-models/research/configuration.md). Provider `permissions` default `ask`. Do not map `build` / `plan` onto Clowdy's presets. Isolate config and the database from the home directory, and prove a tool's `git` still sees the person's own config.

The install refusal in `existingOpenCodeState()` stays. This machine has `~/.local/share/opencode`, so "Install OpenCode 1" is the wrong button. The launch uses a v2 binary Clowdy owns, or the one already on `PATH` if `opencode --version` is 2.x.

Check: the ACP script in the measurements, against the fake server. `session/new` offers only `local/fake-local`. A shell tool raises `session/request_permission` with `kind: "execute"` when the preset is `ask`, and raises nothing when it is `full`. `~/.config/opencode` and `~/.local/share/opencode` keep their mtimes. `_session/steering` during a held prompt returns `injected`. Cancel is the notification, and `stopReason` is `cancelled`.

## 3. Tell the truth in the window — small

Add the `chatTitle` setting so a `session_info_update.title` that arrives during the turn is kept. OpenCode does not advertise `sessionCapabilities.title`, so Clowdy will not wait after the turn and will not call `session/set_title`. That matches what v2 did.

Do not set `spec.compact` yet. A clean `/compact` already emits `_meta["opencode/compaction"]` with `failed`, and v1 ignores that meta, so the turn looks successful. The button waits until that failure is visible, or a real model returns `completed` and a smaller `used`. Do not set `fork`. v1's `noFork` is what [gaps.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-capabilities/research/gaps.md) already recommends, and the probe agreed: a missing message id still forked the whole session.

Set `limit.context` from the server when it has one. OpenCode uses that number as `usage_update.size`. Do not invent `used`. A server that omits usage, after OpenCode asked for `include_usage`, leaves the ring empty on purpose.

Check: a fake title string becomes the chat title. A stream that includes usage moves the ring to that `used` over `limit.context`. A stream that omits it does not. Fork and Edit stay hidden. The compact control stays hidden.

## 4. Pi behind the same picker — small

Write `models.json` under `PI_CODING_AGENT_DIR` in the daemon's data. Pass `efforts` through from the `thinking` column `pi-models.ts` already reads. Keep the single preset that says Pi does not ask. `PI_OFFLINE=1`.

Check: `--list-models` shows only the chosen id. With `reasoning: true`, the slider lists `off` through `max` and a turn's `thought_level` changes. `usage_update` moves the ring. `~/.pi` is not created. A shell command does not raise a card, and the preset copy says so.

## 5. A real model — large

The owner installs Ollama, LM Studio, or `llama-server`, and one model. An 8B Q4 is on the order of 5 GB. Not done in this research. Nothing was listening on the three default ports.

Check, in the app, on that model: one chat, one shell command that raises a card and runs, cancel, resume, a title, and a compact. Compact either shortens the transcript or fails in the open with the template error, not as a hung turn. If the template failure is the normal result for that model, OpenCode is not the agent and stage 4 becomes the one in front. That is the risk the recommendation is waiting on.

## What this will not include

- A usage badge or a rate limit for a local model
- A prompt-cache claim
- Question cards with the model's choices, until someone maps the `question` tool's `rawInput` on purpose. The permission request does not carry those choices as its options.
- Native sub-agents. `clowdy thread` still works when the shell is allowed.
- Editing the person's OpenCode or Pi config to point them at the local server outside Clowdy
