# Antigravity CLI: install, ACP probe, what was built (CLO-488)

Measured 2026-12-02 on macOS arm64, `agy` **1.5.22**, protocol v1. First **signed out** (install and probe, the sections below up to "Signed in"), then **signed in** by the owner (`agy acp --login`, a Starter Quota account) for the real chats. Probe scripts: `probe/acp-probe.mjs`, `probe/acp-chat.mjs` (raw ACP, real prompts), `probe/daemon-driver.py` (the throwaway daemon's HTTP API); records in `probe/records/`.

## Install (the app's own path)

Throwaway daemon, `agent.maintain` `{id: antigravity, action: install}`; the script is `https://antigravity.google/cli/install.sh` (242 lines, read before it ran).

- Card before: `missing`, `canInstall`, `installCommand` `curl ... | bash`. After about 5 s: `ready`, `version 1.5.22`, `release current 1.5.22`, `canUpdate`, `updateCommand agy update`. Job message `Installed 1.5.22`.
- **What it changed on the machine** (home listing, `~/.local/bin`, `~/.config`, `~/.cache`, `~/Library/Application Support`, `~/Library/Caches` and the rc files compared before and after):
  - new `~/.local/bin/agy` (233 MB; the script checked its sha512 against the release manifest first);
  - new `~/.cache/antigravity/staging` (the script's own staging, emptied on exit);
  - **three shell profiles changed**: `agy install` appended a blank line, `# Added by Antigravity CLI installer` and `export PATH="/Users/bionic/.local/bin:$PATH"` to **`~/.bashrc`, `~/.profile` and `~/.bash_profile`** (not `.zshrc` or `.zprofile`; the login shell is zsh, so the owner's terminal is unaffected, but a bash session now has `~/.local/bin` first in its PATH). Nothing else in those files was seen to change. `agy install` has a flag `--skip-aliases` ("Bypasses shell profile alias purging"): what that purges was not found, and the three files held no `alias` line afterwards; only hashes of the files were kept before the run, not copies, so a removed alias cannot be ruled out.
  - nothing else in the home folder, `~/.config`, or `~/Library` changed.

## Probe (signed out)

`initialize`: `agentInfo` "Antigravity ACP Server" 1.5.22; `loadSession`; `promptCapabilities` image and embeddedContext; `sessionCapabilities` `resume`, `close`, `load`, `list`, **`additionalDirectories`** (so the folders of a project are sent; the engine does that by itself); `mcpCapabilities.http`; `_meta.antigravity { tier: true, systemPrompt: { append: true } }` (a system-prompt switch of its own, not the `sessionCapabilities.systemPrompt` Clowdy reads, and the shape of its request was not seen); `auth.logout`; `authMethods`: `oauth-personal` "Log in with Google", `oauth-business` "Log in with Gemini Enterprise", `gemini-api-key`, `agent-platform` (Application Default Credentials).

`session/new` signed out: `-32000 Authentication required`. So it takes no prompt without an account, and the options of a session (models, modes, permission rules, commands) were not seen.

In the daemon, a chat message to Antigravity ends with: `Antigravity is not signed in. Run \`agy acp --login\` in a terminal, then start again.`

`agy models`: signed out, `Fetching available models...` / `Error: Please sign in to view available models. Launch the CLI without arguments to sign in.`, exit 1. `agy usage`: the same for usage. `agy update`: `Checking for updates... (current version 1.5.22)` / `You are already on the latest version.`, exit 0. `agy conversations compact` exists, but it shrinks stored conversations; it is not an in-chat compaction command.

Sign-in: `agy acp --login` (fake `HOME`, a fake `open` on the PATH, stdin closed, stopped by itself) prints `Open this link in a browser to log in with Google:` and a Google OAuth link (redirect `https://antigravity.google/oauth-callback`), tries to open it, then `Then paste the authorization code, or the full URL of the page you land on, and press Enter:` and **reads the code from standard input**; with stdin closed it ended `login cancelled: no authorization code was entered`. The daemon's sign-in runner has no way to send that code, and the card has no field for it.

## Signed in: the real chats (2026-12-02)

Method: a throwaway daemon (`CLOWDY_DATA_DIR`, personal, workspaces and projects folders of its own, real `HOME` so `agy` finds the login) and a throwaway git repo with two harmless text files; raw ACP runs (`probe/acp-chat.mjs`) for what the daemon does not show. About 25 short prompts in all (every one carries Clowdy's system prompt through the daemon, about 15,000 tokens); the weekly quota that `agy usage` reports went from 100% to 84% left, so a Starter Quota account has room for roughly 150 such prompts a week.

`agy models` prints `id<TAB>name` rows (`gemini-4-hydrogen-high`, `-xhigh`, `-medium`, `-low`). `agy usage` prints one row, tab separated: `Gemini Models  Weekly Limit Remaining  91%  2026-12-10T00:45:50Z`.

`session/new` now answers (`probe/records/agy-signedin-new.json`):

- `configOptions`: `model` (category `model`, one value `gemini-4-hydrogen`), `thought_level` (low, medium, high, xhigh named "Extra"; current `high`), `mode` (category `mode`: `default` "Ask before edits and commands, per your permission settings", `accept-edits` "Approve file edits in the workspace without asking", `auto` "Approve edits and safe commands; ask before irreversible actions", `plan`). Legacy `models` fold the level into the id (`gemini-4-hydrogen-high` ...) and are not what Clowdy uses. `_meta.antigravity.tier` `{name: "Antigravity Starter Quota", id: "free-tier"}`.
- `available_commands_update`: `goal`, `compact`, `schedule`, `browser`, `plan`, `grill-me`, `learn`, and the skills it finds.
- `usage_update` carries `used` and `size` (1,048,576 tokens); the prompt answer carries `usage` (input, output, cached, thought, total).

What each real chat did:

| Check | Through | What happened |
| --- | --- | --- |
| `ask` preset (mode `default`), prompt "Run `wc -l notes.md fruit.txt`" | daemon | a `reasoning` item, a `run_command` tool (`CommandLine`), then an **approval card** (`allow_once`, `allow_always`, `reject`; the agent itself offers `allow` and `deny`, Clowdy adds "always"). After "allow once" the answer was the real `wc` output. |
| `full` preset, "Run `sleep 120`" | daemon | no card; the command ran, as a background `task-3`, and the agent said it was waiting |
| cancel during that `sleep` (`run.cancel`) | daemon | the run ended `cancelled` within 6 s; no `agy` and no `sleep` process stayed |
| second message to the same chat after the cancel | daemon | "You asked me to run `sleep 120`": the session and its history came back |
| `/compact` as a message (`chat.compact` was refused: no command declared) | daemon | "Context compacted. Ready for your next instruction."; the context went from 17,995 to 14,418 tokens. After `compact: '/compact'` was declared, `chat.compact` ran as a turn and succeeded; the context read 17,951 afterwards, up from 14,418, because a conversation that small and already compacted has nothing left to shrink |
| `accept-edits`, "Run `date`" | raw | a permission request (`kind: execute`, options `allow`, `deny`): still asks for a command |
| `accept-edits`, "Append plum to fruit.txt with your edit tool" | raw | `edit_file` ran with no request, and a diff came back |
| `auto`, `date`, `uname -s` | raw | no request |
| `auto`, `rm fruit.txt` | raw | **no request either**: `rm` of one file was not "irreversible" to it; the file was gone (restored with `git checkout`) |
| `thought_level` `low`, mode changes | raw | `session/set_config_option` took both and answered the new options |
| titles | raw, daemon | `session_info_update {title}` right after the first message and in `session/list`: "Run Date Command In Shell". Through Clowdy, with the system prompt in front of the first message, every chat was titled from that prompt: "Clowdy Desktop App Orchestrator Setup" |
| system prompt | raw | `session/new` `_meta.antigravity.systemPrompt.append` (a string) works: the agent answered with the secret word it was given. `systemPrompt` as the draft ACP field is ignored. It is **not kept across processes**: `session/resume` without it answered "none was provided", with it the word. After the build below, a chat resumed in a new daemon process still named `clowdy:orchestrate` as its skill |
| `session/new` with no prompt | raw | leaves an untitled 416 KB conversation (`agy conversations list`; `session/list` and `session/close` do not remove it) and an empty folder in `brain/`; `agy conversations clean --yes <id>` removes the conversation |

## Built

`providers/antigravity.ts`:

- `read` is `agy usage` now: exit 0 with rows is signed in and the weekly window (`Week`, used percent, reset time); a "Please sign in" failure is signed out; anything else is unknown. 10 minutes fresh.
- `models` opens a session with no prompt (`acp-options.ts` `openedSession`), reads the `model` option with the `thought_level` levels (`gemini-4-hydrogen`, low to xhigh, default high), and deletes the conversation the read made with `agy conversations clean --yes <id>`. A signed-out `session/new` (`-32000`) says to run `agy acp --login`.
- presets `ask` (`default`), `accept-edits`, `auto` and `full`, each as seen above; `ask` stays the default; the `auto` text is the CLI's own ("asks about irreversible ones") and the card does not claim more.
- `spec.compact` `/compact` (seen to work) and `spec.systemPromptMeta` (the system prompt in `_meta`, below); the chat-title switch is declared and **off by default**: the titles Antigravity gives with Clowdy's prompt are "Clowdy Orchestrate Shell Date" for a `date` prompt.
- the earlier `updater`, release check and no `login` stay.

The one engine change: `AgentSpec.systemPromptMeta` (`engine/acp/catalog.ts`), carried by `ResolvedAgent` (`registry.ts`) and read by the v1 layer (`v1.ts`): the `_meta` it returns is merged with `sessionMeta` on `session/new`, `session/resume` and `session/load`, and the system prompt is no longer put in front of the first message of that agent. ACP v1 only.

Tests: `test/providers-antigravity.test.ts` (usage rows, sign-in, models with the clean call, presets), the case in `test/acp-session.test.ts` and `systemPromptMeta` in `test/acp-helpers.ts`.

## Not built, and why

- **A `plan` preset**: `plan` is a working mode (the agent plans first), not a permission policy.
- **A model list beyond one model**: the session has one model; the levels are its `thought_level`. A plan with more models was not seen.
- **Plan name**: `_meta.antigravity.tier` has it, but only a session shows it, and a read that opens one on every refresh is what `models` already limits to ten minutes; the card shows the weekly window only.
- **Accepting "always"**: the agent offers `allow` and `deny` only; "allow always" is Clowdy's own, per run.
- **The sign-in button**: `agy acp --login` needs a code pasted back (above).
- **Titles on by default**: see above.
- **Fork**: not advertised.

## Cleanup of the owner's home

Done: all 11 conversations of the trial (`agy conversations clean --yes <ids>`; the owner had none), the `brain/<id>` folders of the 13 sessions, and the log and `implicit` files of the trial's runs. Left: `~/.gemini/antigravity-cli/{bin/agentapi (a two-line launcher), daemon, persistent_terminals, jetbox_summaries_proto.pb, cache/conversation_metadata.json, conversation_summaries.db-shm and -wal}`, `~/.gemini/sandbox/profiles` (the CLI's own working files, written by every run), and one row in `conversation_summaries.db` for an empty conversation that `clean` deleted (`ddaef7ca...`, path of the throwaway repo).

## What the owner has to do

Nothing for chats. `agy acp --login` again only if the login ends. To see a plan with more models, run `agy models` on it.
