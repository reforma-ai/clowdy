# Antigravity CLI: install, ACP probe, what was built (CLO-488)

Measured 2026-12-02 on macOS arm64, `agy` **1.5.22**, protocol v1, **signed out**: no Google account was available and none was used, so everything that needs one was not seen. Probe scripts: `probe/acp-probe.mjs`, `probe/chat-trial.py`; records in `probe/records/`.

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

## Built

`providers/antigravity.ts`: `updater: ['update']` (the command is in `agy --help` and ran); `read` from `agy models` (exit 1 with "sign in" is signed out; exit 0 is signed in, which was not seen; anything else is unknown), 10 minutes fresh; comments with the evidence. No `login` is declared, so the card gives the terminal command and no button. Tests: `test/providers-antigravity.test.ts`.

## Not built, and why (nothing of it was seen)

- Models, effort, modes and permission presets: a session cannot be opened signed out. The existing presets (`ask` with mode `default` and strict, `full`) are the earlier research's and were not checked against a session; Google lists default, accept-edits and plan modes.
- A compact command, titles, usage windows, fork: no evidence.
- The sign-in button: needs a code pasted back (above).

## What the owner has to do, then what to run

1. In a terminal: `agy acp --login`, open the link, sign in with Google, paste the code. (Or `agy` with no arguments.)
2. Then, from this worktree: `agy models` (the list and its format), `agy usage`, and `bun .briefback/provider-trial/probe/acp-probe.mjs out.json /tmp agy acp --process-per-session` (the options of a session: model, thinking, mode, and whether a `model` option exists), and one chat in the app (permission prompts, tool calls, titles, `/compact` or similar).
