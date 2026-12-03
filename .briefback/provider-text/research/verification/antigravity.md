# Antigravity

Verdict: **unchecked for a live answer, wire-level pass.** A custom agent with no tools and our own system prompt is possible and was seen on the wire. The hosted model itself answered HTTP 503 `No capacity available for model gemini-4-hydrogen-<level> on the server` to every real call in this pass (all four levels, from about 00:42 to 01:13 local time on 2026-12-03; the account offers only these four, which an invalid `--model` lists), so no real answer, no real parse and no real time were observed. The candidate below is a recipe on paper plus the wire proof, not a recipe that ran end to end on the owner's login.

`agy` 1.5.22, macOS. Real calls on the owner's login that reached the model: 9, all ended in 503 retries (none answered). Stand-in runs (no model, no login): 14. Harmless text only.

## The candidate recipe

A custom agent file, in a folder that Clowdy owns (any folder, not the person's):

`<agentDir>/.agents/agents/oneshot.md`

```md
---
name: oneshot
description: One shot text agent
tools: []
excludeDefaultComponents: true
---
<instruction text, one line or more>
```

Run it with the real `HOME` (see below), an empty working folder, the prompt on standard input:

```sh
agy --add-dir <agentDir> --agent oneshot --output-format json --print-timeout 25s
```

- No `--print`: when standard input is not a terminal, `agy` reads the prompt from it (seen on the stand-in with the title prompt: the request carried exactly that text in `<USER_REQUEST>`). `--print`/`-p` needs the prompt as its value (`--print` alone: `flag needs an argument`; `--print --output-format ...` took the next flag as the prompt and exited 2), so with the prompt on stdin the flag is left out.
- `--agent <path>` does not work (`unknown agent "/tmp/.../oneshot.md" (no custom agents are available)`). The agent has to be found in `.agents/agents/` of the working folder, of `--add-dir`, or in the person's global folders. `--add-dir <agentDir>` finds it from outside the working folder, with no prompt for trust in the print run.
- Do not add `--effort` with a `--model` of the family (`gemini-4-hydrogen-medium --effort low` exits 1: `--model ... conflicts with --effort=low`). The default model needs neither. Which model a quick text run should pin was not decided: every level was 503.
- Environment: nothing special on the real login. A fake `HOME` loses the login (see Login).
- Answer: stdout is one JSON object, `{"conversation_id","status","response","error","duration_seconds","num_turns","usage","finished_reason"}` (field list from the docs; seen on the stand-in and in the error cases). Use `response` when `status` is `"SUCCESS"` and the exit code is 0. `--output-format text` prints the response alone (seen on the stand-in).
- Exit codes seen: 0 on success; 1 for an invalid model selection (JSON envelope with `status: "ERROR"`, `finished_reason: "error"`, nothing saved); 3 for `--print-timeout` (`finished_reason: "print_timeout"`, `error` text, stderr line `AGY_ERROR: {"short_error":...,"reason":"print_timeout"}`), after 22 to 28 s wall for a 15 to 25 s limit. Not seen: the unauthenticated run (the docs say it exits with `authentication required` instead of hanging).

## What the stand-in showed (the request on the wire)

The stand-in is a tiny Bun server (`probe/standin.ts` beside these pages, the same one the Copilot and Hermes pages use; `probe/run.ts` runs a command with stdin, a timeout and the exit code, `probe/wire.ts` prints a logged request) that speaks the Gemini API and logs request bodies. `agy` was pointed at it with `GEMINI_API_KEY=<fake>`, `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:<port>`, `--settings '{"modelProvider":"gemini"}'` and a fake empty `HOME`, so no login, no quota and none of the owner's files were involved. This is the "direct Gemini API" route, not the hosted `cloudcode` route of the login; the CLI is the same but the request builder of the two routes was not compared (model `gemini-3.1-pro-preview` in the logs).

| Run | System prompt | Tools in the request |
| --- | --- | --- |
| Default agent | 14,027 characters (`<identity>You are Antigravity ...`) | 15: `read_file`, `run_command`, `manage_task`, `update_steps`, `send_message`, `schedule`, `invoke_subagent`, `define_subagent`, `manage_subagents`, `write_file`, `edit_file`, `search_web`, `run_workflow`, `swarm`, `ask_question` |
| Custom agent `tools: []`, `excludeDefaultComponents: true` | 97 characters: `<System Prompt>\n<our text>\n</System Prompt>`, nothing else | 1: `manage_task` |
| Same without the `tools` key | 97 | 1: `manage_task` |
| `tools: [read_file]` | 97 | 2: `read_file`, `manage_task` |
| `tools: []` without `excludeDefaultComponents` | 6,585 | 1: `manage_task` |

- `manage_task` is not removable by any frontmatter variant tried. Its declaration: manage the background tasks of this conversation (`list`, `status`, `send_input`, `kill`). With no shell tool there is no task to list, so it can do nothing, but "no tools declared" is not literally true. That is the one place criterion 1 is met by effect and not by absence.
- The user message is our prompt wrapped in `<USER_REQUEST>`, plus `<ADDITIONAL_METADATA>` (the local time) and a `<USER_SETTINGS_CHANGE>` note about the model. One request per run: no second (title) request in the stand-in log.
- **The person's files.** With a fake `HOME` holding `~/.gemini/GEMINI.md` (a marker rule) and `~/.agents/skills/zzmarker/SKILL.md`, the default agent's request contained both markers; the custom agent's request contained neither. The `excludeDefaultComponents` agent drops rules and skills (the changelog says it keeps post-invocation hooks).
- **MCP is not dropped.** With `~/.gemini/config/mcp_config.json` naming a stdio server (a Bun script that answers `initialize` and `tools/list`), the server was started in both runs (it logged `server/discover`, `initialize`, `tools/list`), and the custom agent's request grew to 4 tools: `call_mcp_tool`, `list_resources`, `read_resource`, `manage_task`. The server's own tool was not listed in the request, only the meta-tools. A person with a configured MCP server therefore gets those servers started and three more declared tools. No flag or settings key to turn MCP off for one run was found in the docs (`agy mcp disable` changes the stored config, which a recipe must not do). The owner's `mcp_config.json` is empty today (0 bytes), so their run would not show this.
- **Hooks and plugins were not tested.** `~/.gemini/config/hooks.json` and plugins are loaded in every run per the docs; the owner has none today.

## The login and the real folders

- **Login.** `agy usage` with an empty `HOME`: `Error: Please sign in to view account usage...`, exit 1 (0.7 s). With the real `HOME`: `Gemini Models  Weekly Limit Remaining  84%  2026-12-10T00:45:50Z`. So the login is tied to the real `HOME` (the keychain entry `gemini`/`antigravity` exists; no file with a token was found under `~/.gemini`) and a recipe runs with the real `HOME`: the person's `~/.gemini` is read and written. No sign-in was started and none of the commands opened a browser.
- **What a run leaves** (real `HOME`, each run, answered or not): a conversation file `~/.gemini/antigravity-cli/conversations/<id>.db`, a folder `brain/<id>/` with `transcript.jsonl` (the prompt text, in clear), a row in `conversation_summaries.db`, an entry path-to-id in `cache/last_conversations.json`, a new `log/cli-<timestamp>.log` (38 files accumulated), some `implicit/*.pb`, `presence/`, and a changed `cli.log` link. All runs are listed `(untitled)` by `agy conversations list`.
- **Cleaning.** `agy conversations clean --yes <id>` (the id is `conversation_id` of the JSON, or the one `agy conversations list` shows) deletes the `.db` and reclaims the space. It leaves `brain/<id>/` (the transcript with the prompt text) and the `last_conversations.json` entry. The brain folders of my runs I removed by hand; the three cache entries of my temp folders are noted at the end of this page. A run that is killed (no JSON printed) leaves a conversation whose id is not known; the next `agy conversations list` shows it. A recipe needs `--print-timeout` shorter than Clowdy's 30 s kill for that reason.
- **No title.** The changelog says `-p` runs stopped making the background title request (1.5.x), the stand-in log held one request per run, and the conversations stay `(untitled)`. No `session_info_update` exists in print mode. The earlier trial's titles come from ACP sessions, not from this command.

## What I could not check

- Any answer from the real model: 503 for `gemini-4-hydrogen-high` (default), `-xhigh`, `-medium`, `-low`, on 9 calls, including three with the candidate recipe. So: no real parse, no real time, no real check that `date` and a file write are refused (on the wire there is no `run_command` or `write_file` in the request, so the model has no way to call them).
- Whether the hosted route builds the same request as the direct route (same CLI, but not compared).
- Hooks, plugins, and whether `--settings` has a key that turns MCP off.
- The 30 s budget: the default of the CLI is to retry a 503 for as long as the print timeout allows (it retried 6 times in 90 s before my timer killed it).
- Windows.

## Temp folders and leftovers

Removed by me: the nine conversations of the real calls (`agy conversations clean --yes <id>`, explicit ids only) and their `brain/<id>` folders, and the three entries of my temp folders in `cache/last_conversations.json` (a file my first run created; it is now `{}`). Left: `log/cli-*.log` files (the CLI's own, rotating) and `implicit/*.pb`. Four conversations that were in the list when I started (from `acp-worker` logs, i.e. the app's own ACP sessions) were gone by 01:09; I ran no `clean` that could match them.
