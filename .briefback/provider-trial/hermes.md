# Hermes Agent: install, ACP probe, what was built (CLO-488)

Measured 2026-12-02 on macOS arm64, Hermes Agent **0.23.6** (stable, `a6d60eda2aa6`), protocol v1. Probe scripts: `probe/acp-probe.mjs`, `probe/acp-script.mjs`.

## Install (the app's own path)

Throwaway daemon with its own data folder, then `agent.maintain` `{id: hermes, action: install}`. The installer is `https://hermes-agent.nousresearch.com/install.sh --non-interactive` (1350 lines, read before it ran: stages `prerequisites`, `repository`, `venv`, `python-deps`, `config`, `products`, `complete`; `setup` and `gateway` need a terminal and are skipped).

- Card before: `missing`, `canInstall`, `installCommand` `curl -fsSL ... | bash -s -- --non-interactive`. After about 5 minutes: `ready`, `version 0.23.6`, `release current 0.23.6`, `canUpdate`, `updateCommand`. Job message `Installed 0.23.6`.
- **What it changed on the machine** (home folder listing, `~/.local/bin`, `~/.local/share`, `~/.cache` and the rc files compared before and after):
  - new `~/.hermes` (3.4 GB): `hermes-agent` (a clone of the v0.23.6 release), `tools` (uv 0.13.5, Python 3.14.9, Node, pnpm, ripgrep, ffmpeg, Chromium 191 MB, the computer-use driver 66 MB), `config.yaml`, `.env`, `SOUL.md`, `skills`, `logs`, `state.db` and the rest of its state;
  - new `~/.local/bin/hermes`, `hermes-acp`, `hermes-agent` (three small launcher scripts);
  - new `~/.cache/uv`;
  - **no shell profile changed**: `~/.zshrc` and `~/.zprofile` (the login shell is zsh) already had a `.local/bin` PATH line, so the script's `append_shell_path` skipped them (sha of `.zshrc .zprofile .bashrc .profile .bash_profile` identical before and after). `~/.local/share` unchanged.
- No sudo, no Homebrew install (git was already there). The script does ask for sudo only with a terminal (`libatomic` on Linux).

## Probe

`initialize`: `agentInfo hermes-agent 0.23.6`; `loadSession`; `promptCapabilities.image`; `sessionCapabilities` `fork`, `list`, `resume` (no `close`, `title`, `additionalDirectories`); `authMethods`: one, `hermes-setup` "Configure Hermes provider", `type: terminal`, `args: ['--setup']` (that is `hermes acp --setup`).

`session/new` (about 1.7 s for the whole `initialize` + `session/new`):

- With a provider (this machine has an Anthropic login that Hermes found by itself; `hermes status` says "Anthropic (not set)" and "no auth providers", yet a prompt ran): `edit_approval_policy` (category `mode`: `ask` Default, `workspace_session` Accept Edits, `session` Don't Ask), `model` (category `model`: 18 choices, `provider:model` ids such as `auto:anthropic/claude-opus-4.6`, `anthropic:claude-opus-5-5`), `reasoning_effort` (category `thought_level`: none, minimal, low, medium, high, xhigh, max, ultra), plus the legacy `modes` (`default`, `accept_edits`, `dont_ask`) and `models`.
- With nothing (fake `HOME`, empty `HERMES_HOME`, scrubbed environment): only `edit_approval_policy` and `reasoning_effort` (with a first value `default`). **No `model` option.** A prompt then streams `Hermes is not connected to any AI provider yet. Run hermes model to pick one, type /login in chat, or add a key with hermes auth add <provider>` and ends with `-32603 Internal error` (`admitted_turn_failed`). No model was called.
- `session/set_config_option` took `edit_approval_policy=workspace_session`, `reasoning_effort=high`, `model=anthropic:claude-sonnet-5-5`, and each answered the new options.
- Commands: help, model, tools, context, reset, compress, steer, queue, usage, status, version, title, undo, retry. Seen without a model call: `/compress` on an empty session ("No changes from compression: 0 messages"), `/title X` ("Session title set", then a `session_info_update` with the title), `/usage` (an `Account limits` block with the Anthropic windows of this account, prose), `/model` ("Current model: ... Provider: ...").
- **One real prompt was sent, by mistake: I assumed no provider was configured**: "Say hello" answered "Hello! What can I help you with?", 4 input and 13 output tokens (14,483 in all with the cached prompt), on the owner's Anthropic login that Hermes picked up. It showed that streaming, `usage_update`, and the final `usage` work. No tool call, so permission requests were not seen. No second prompt was sent.
- Every `session/new` adds an empty row (source `acp`, 0 messages) to `~/.hermes/state.db`; `hermes sessions list` hides them. It also starts Hermes's gateway as a background process that exits after 600 idle seconds (`gateway.unmanaged_idle_exit_seconds`).

Sign-in output: `hermes auth add nous --type oauth --no-browser` (real `~/.hermes`, stopped after 12 s, nobody entered the code) printed `Portal: https://portal.nousresearch.com`, then `Open: https://portal.nousresearch.com/manage-subscription?user_code=2MKA-8TKY` and `If prompted, enter code: 2MKA-8TKY`. The first link is the portal's home page, so `parseSignInOutput` now prefers the link that carries the code. `hermes login` still exists and says "Deprecated. Use `hermes auth` ... `hermes model` ... or `hermes setup`". `hermes portal login` takes no options and is interactive.

`hermes update --check` printed `✓ Up to date with the latest release (stable v0.23.6 (a6d60eda2aa6)).` and exited 0. `hermes update --help` has `--yes` ("Run without blocking on prompts"), `--check`, `--no-backup`.

## Built

`providers/hermes.ts`: a model list and the levels from `session/new` (`acp-options.ts`, shared); a sign-in read from the same session (a `model` option means a provider); `login` through Nous Portal's device flow; `spec.login: hermes model` (was the deprecated `hermes login`); the chat-title setting; `updater` `update --yes` with `--check` read for the current case; `latestRelease` from the GitHub release; `freshMs` 30 minutes. `compact: /compress` and the edit-policy permission presets stay (both seen to work). `login.ts`: `parseSignInOutput` prefers the link that carries the code. Tests: `test/providers-hermes.test.ts`, two cases in `test/providers-login.test.ts`, `FAKE_ACP_NO_MODEL` in the fake agent.

## Not built, and why

- **Fork and Edit**: `sessionCapabilities.fork` is advertised, but the v1 layer has no message-scoped fork.
- **Plan usage**: `/usage` is prose of the account's provider windows (here Anthropic's, which the Claude Code card already shows); `hermes usage` says "No account usage available for provider 'auto'".
- **A one-click sign-in for every provider**: Hermes has dozens (keys, OAuth, Nous Portal). The button runs Nous Portal's; the rest is `hermes model` (an interactive screen) in a terminal.
- **Accepting a permission request**: not seen. The approval options (`allow_once`, `allow_session`, `allow_always`, `deny`) are from the earlier research of the source, not from a run: a tool call needs a model.
- **Automatic titles**: `/title` works; whether Hermes titles a session after its first message was not seen in the one turn.
- **Signed-out message of a run**: the prompt ends with `-32603 Internal error`, and the useful sentence arrives as an assistant message. The failure card cannot say "not signed in" for it without an engine change (classify that message or `admitted_turn_failed`).
