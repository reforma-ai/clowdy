# Hermes Agent: install, ACP probe, what was built (CLO-488)

Measured 2026-12-02 on macOS arm64, Hermes Agent **0.23.6** (stable, `a6d60eda2aa6`), protocol v1. First with no model called (install, probe), then with the owner's Anthropic account (`hermes model` chose Claude Sonnet 5.5) and real chats. Probe scripts: `probe/acp-probe.mjs`, `probe/acp-script.mjs`, `probe/acp-chat.mjs` (raw ACP, real prompts), `probe/daemon-driver.py` (the throwaway daemon's HTTP API).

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

## Signed in with Anthropic: the real chats (2026-12-02)

Method: a throwaway daemon (own data, personal, workspaces and projects folders; the real `HOME`, so Hermes finds its login) and a throwaway git repo with two harmless files. About ten short prompts on Claude Sonnet 5.5. Records: `probe/records/hermes-signedin-new.json`, `probe/records/hermes-edit-policies.json`.

`session/new` now (`hermes-signedin-new.json`): `edit_approval_policy` (`ask`, `workspace_session`, `session`), `model` with **17 Anthropic models** (`anthropic:claude-fable-5-2` ... `anthropic:claude-haiku-4-5-20251001`; no `Auto` entry now) and current `anthropic:claude-sonnet-5-5`, `reasoning_effort` (none, minimal, low, medium, high, xhigh, max, ultra) at `xhigh`, a context of 1,000,000 tokens. `authMethods` are now `anthropic` ("Authenticate Hermes using the currently configured anthropic runtime credentials") and `hermes-setup`. The card read: signed in, "Provider: Anthropic". `hermes status` says Model claude-sonnet-5-5, Provider Anthropic.

`hermes usage` now prints the provider's account limits, which it did not with the provider `auto`:

```text
📈 Account limits
Provider: anthropic
Current session: 38% remaining (62% used) • resets in 2h 20m (2026-12-03 00:30 -03)
Current week: 75% remaining (25% used) • resets in 5d 13h (2026-12-08 12:00 -03)
```

(the owner's own Anthropic windows: Claude Code and Hermes share them, so the numbers are not Hermes's alone).

| Check | Through | What happened |
| --- | --- | --- |
| `ask`, "Run `wc -l notes.md fruit.txt` in the shell" | daemon | the tool ran (`Bash`, title `terminal: wc -l ...`) with **no request**: a shell command is not under `edit_approval_policy` |
| `ask`, "Append the line plum to fruit.txt" | daemon | the agent edited with `printf 'plum\n' >> fruit.txt` in the terminal: no request either. It then tried `git commit` (Clowdy's prompt tells it to commit its own work), which failed on the owner's global git signing (a Secretive key that is not there), and said so |
| `ask`, "Using your file edit tool (patch or write_file, not the terminal) ..." | raw, daemon | `write_file` or `patch` sent `session/request_permission` with a diff, **two options** (`allow_once`, `deny`; there is no `allow_session` or `allow_always`), tool call id `edit-approval-1`. In the daemon an approval card (`file_change`, the path), "allow once" wrote the file |
| `workspace_session` (Accept Edits), same prompt | raw | `patch` ran with no request (a `write_file` first was refused by Hermes itself: "has not seen its full current content", so the agent read the file and patched) |
| `session` (Don't Ask), create `.env` | raw | **still asked** (`.env` is sensitive; the source lists `.env`, `.env.local`, `.env.production`, `id_rsa`, `id_ed25519`, and any path with `.git` or `.ssh`); "deny" returned "Edit approval denied by ACP client; file was not modified" |
| `session`, `rm -rf ./nothing-here` in the terminal | raw | no request; the result said "Command was flagged (recursive delete) and auto-approved by smart approval": a dangerous command is Hermes's own `approvals` setting (smart on this machine); `manual` and `off` were not tried because they change the person's config |
| `sleep 120`, then `run.cancel` | daemon | `cancelled` within 6 s, no `sleep` process left |
| second message after the cancel | daemon | "You asked me to run `sleep 120` ..." (the session came back) |
| `chat.compact` (`/compress`) on a 12-message chat | daemon | "Compressed: 12 → 12 messages, Approx request size: ~6,779 → ~8,038 tokens": the command runs, a conversation that small has nothing to shrink; a long one was not tried |
| reasoning level | raw, daemon | `session/set_config_option reasoning_effort=low` took; a chat created with effort `low` ran on it |
| titles | raw, daemon | `session_info_update` right after the first message with the first 48 characters of it ("Using your file edit tool (patch or write_file…"), then one a second later from a small model call ("Append plum to fruit.txt"). Through Clowdy, with the system prompt in front of the first message, they were "Clowdy is a desktop app: the user chats with an…" and "Orchestrate engineering tasks in trial-agy" |
| usage | raw | `usage_update` `used` and `size` after every step, and `usage` in the prompt answer |

A Hermes session of Clowdy is stored with source `local`; every `session/new` of a read adds an empty `acp` row (listed below under cleanup).

## Built

`providers/hermes.ts`: the model list and the levels from `session/new` (`acp-options.ts`, shared), a sign-in read from the same session (a `model` option means a provider; the detail names it) and now the **account limits from `hermes usage`** (`readHermesUsage`: `Session` and `Week` windows, a reset time with its offset; another provider prints `No account usage available` and the card says so); `login` through Nous Portal's device flow; `spec.login: hermes model`; the chat-title switch **declared and off** (the titles read Clowdy's prompt, above); `updater` `update --yes` with `--check`; `latestRelease` from the GitHub release; `freshMs` 30 minutes. `compact: /compress` stays (it ran on a real conversation; its effect on a long one was not seen). The presets keep the edit policy (`ask`, `accept-edits` as `workspace_session`, `full`) with texts that say what was seen: they govern file edits, and commands follow Hermes's own approval setting. `login.ts`: `parseSignInOutput` prefers the link that carries the code. Tests: `test/providers-hermes.test.ts`, two cases in `test/providers-login.test.ts`, `FAKE_ACP_NO_MODEL` in the fake agent.

## Not built, and why

- **Fork and Edit**: `sessionCapabilities.fork` is advertised, but the v1 layer has no message-scoped fork.
- **A one-click sign-in for every provider**: Hermes has dozens (keys, OAuth, Nous Portal). The button runs Nous Portal's; the rest is `hermes model` (an interactive screen) in a terminal.
- **A "dangerous commands" preset**: those go through Hermes's `approvals` setting in its own config, which Clowdy does not write; the card says commands follow it.
- **"Allow always" from Hermes**: the agent offers `allow_once` and `deny`; "always" is Clowdy's own, per run.
- **Titles by Hermes, on**: see above. Turning `title_generation` off in Hermes's own config would stop its second model call, which is the person's setting.
- **Signed-out message of a run**: the prompt ends with `-32603 Internal error`, and the useful sentence arrives as an assistant message. The failure card cannot say "not signed in" for it without an engine change (classify that message or `admitted_turn_failed`).
- **Compressing a long conversation**: only the command and its report were seen.

## Cleanup of the owner's home

Done: the 10 sessions of the trial (6 empty `acp` rows from reads, 4 chats; `state.db` had none before; `hermes sessions delete --yes <id>` for each). The gateway that the reads started (`gateway.pid`, `gateway.sock`, a Python process and its `osascript` child) ended by itself ten idle minutes after the last read, and `.clean_shutdown` came back. `~/.zshrc`, `~/.bashrc`, `~/.profile`, `~/.bash_profile` and `config.yaml` have the hashes they had before.

Not cleaned, and not mine to edit: Hermes's own logs (`~/.hermes/logs/agent.log`, `errors.log`, `gateway*.log`), its caches (`cache/model_catalog.json`, `cache/prompt_cache_routes.json`, `provider_models_cache.json`) and runtime state (`state/`, `runtime/`, `cron/` heartbeats), which every run rewrites. **`~/.hermes/auth.json` was rewritten by Hermes itself at 22:11 while it ran** (its hash differs from the one taken before the trial; it holds an `anthropic` credential pool). I did not read or change its values; Hermes updates it as it uses and refreshes the login, so if Hermes or Claude Code ever asks for a login again after this trial, that file is the place to look.

## What the owner has to do

Nothing for chats. To have Hermes ask about shell commands (the app cannot), set its own `approvals` mode in `hermes config`; to stop its second title call, `title_generation.enabled: false`.
