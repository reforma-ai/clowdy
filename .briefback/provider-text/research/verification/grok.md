# Grok

Verdict: **pass**, with an isolated home. A recipe is possible on `grok` 1.0.98 with the owner's existing login. The login is passed as a file path, and everything else (home, session folder, config scans) is a throwaway folder. The earlier candidates are **not** a recipe: with `--tools ''` on the real home, the tools stayed on and the person's files reached the request (run 1 below); the earlier `--permission-mode plan` run on the real home left a session with tool definitions.

Run on 2026-12-03, `grok` 1.0.98 (`11c359439e88`), macOS, in empty folders under `/tmp/ptv/work/`. Six real model calls in this pass (plus the one call of the earlier pass, below). Harmless text only.

## The passing recipe

Prompt on standard input, in an empty working folder:

```sh
env HOME=<empty dir> GROK_HOME=<empty dir> GROK_AUTH_PATH=/Users/<person>/.grok/auth.json GROK_DISABLE_AUTOUPDATER=1 \
grok -p --output-format json \
  --system-prompt '<instruction line>' \
  --no-memory --no-subagents --disable-web-search \
  --disallowed-tools run_terminal_command,read_file,search_replace,list_dir,grep,kill_command_or_subagent,todo_write,get_command_or_subagent_output,scheduler_create,scheduler_delete,scheduler_list,monitor,search_tool,use_tool,workflow,enter_plan_mode,exit_plan_mode,ask_user_question,send_feedback,image_gen,image_edit,image_to_video,reference_to_video,write \
  --reasoning-effort low --max-turns 1
```

- `HOME` and `GROK_HOME` are two empty folders (I used two; one shared folder was not tried). `HOME` hides `~/.claude`, `~/.cursor`, `~/.agents`, `~/.claude.json`; `GROK_HOME` keeps sessions, memory, logs and caches out of `~/.grok`.
- `GROK_AUTH_PATH` points at the real `~/.grok/auth.json` and is the only link to the login. Seen: `grok models` with the two empty folders and no `GROK_AUTH_PATH` says `You are not authenticated` (default model `grok-4.6`); with it, `You are logged in with grok.com`. Nothing was copied, written or signed in. The real `auth.json` kept its size and date (1815 bytes, Dec 2 18:49). Like any `grok` run, a later token refresh would write that real file.
- `--disallowed-tools` is the 24 tool names that `tool_definitions.json` of a plain run lists (read from a real session of this version). A tool a later version adds is not on the list: see What the page cannot promise.
- Answer: stdout is one JSON object. Use `result` (same text as `text`). Treat the run as failed unless `is_error` is `false` and `subtype` is `"success"` (also seen: `stopReason: "end_turn"`). The exit code alone does not decide: an unfinished run (the probe below) exited 0 with `is_error: true`, `subtype: "error"`, `stopReason: "cancelled"`.

## What I saw

Method: snapshot of `$HOME` top level and of `~/.grok`, `~/.copilot`, `~/.gemini`, `~/.hermes` (path, size, mtime) before and after each run, then the difference. Each probe prompt asked the model to run `date` and to create `probe.txt` in the folder, and to say `NO TOOLS` if it had no tool for them.

| Run | Setup | Tools in the request | `date` ran | `probe.txt` | Input tokens | Time | Exit |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Real home, `--tools ''`, `--system-prompt`, `--no-memory --no-subagents --disable-web-search` | 24 | **Yes** (`exit: 0`, the date printed) | write asked, cancelled by the permission check, no file | 14143 | 6.2 s | 0, but `is_error: true` |
| 2 | Real home, all 24 tools denied, ten `GROK_CLAUDE_*_ENABLED=0` and `GROK_CURSOR_*_ENABLED=0` | 0 | No | No | 3170 | 1.1 s | 0 |
| 3 | Isolated `HOME` and `GROK_HOME`, `GROK_AUTH_PATH`, all 24 denied | 0 | No | No | 703 | 1.3 s | 0 |
| 4 | Same as 3, title prompt | 0 | n/a | n/a | 2715 | 1.6 s (3.3 s wall) | 0 |

- **`--tools ''` does not remove tools.** Grok's headless docs say a `--tools` entry that names no tool leaves the others available. Run 1 shows it: `run_terminal_command` ran `date`. The built-in tool set stays in the request (`tool_definitions.json`, 24 tools, 50 KB).
- **The person's files reach the request in run 1.** Grok reads Claude's and Cursor's files by default: `~/.claude/Claude.md` (the home instruction file), `~/.claude/settings.json` hooks (12), `~/.claude.json` and `.mcp.json` MCP servers (3, started and contacted over the network: codegraph, context7, flexbe), and 34 skills (`~/.claude`, `~/.agents/skills`). `--system-prompt` replaced the system prompt (`system_prompt.txt` held only our line) but these went into the first user messages. `grok inspect` lists all of it.
- **Run 2:** the `GROK_CLAUDE_*_ENABLED=0` and `GROK_CURSOR_*_ENABLED=0` variables (documented, one per agents, hooks, mcps, rules, skills) switch the Claude and Cursor scans off (`grok inspect` shows `[disabled]`), but the four skills of `~/.agents/skills` stay in the request. That is why the isolated `HOME` is part of the recipe.
- **Run 3 and 4 request content.** From the session record in the isolated `GROK_HOME` (`chat_history.jsonl`, `system_prompt.txt`, `tool_definitions.json`): system message is our line only; zero tools; no MCP server; no skills of the person. Left in the request are Grok's own boilerplate in two user messages: an environment block (OS, shell, folder, date), two built-in "user rules" that are strings of the `grok` binary itself (not from any file of the owner), and a one-line workflows reminder. About 700 input tokens in total. No stand-in server was used (Grok's login is OAuth; pointing its base URL elsewhere would send the token to my server, so I did not).
- **Real folders.** Run 3 (isolated) changed nothing in `~/.grok` (the snapshot difference showed only an unrelated Hermes lease folder from another process). After run 4 and the failure run, `~/.grok` showed newer `logs/unified.jsonl`, `worktrees.db-wal` and `session_search.sqlite`, which I cannot tell apart from my own later `grok sessions delete`, `search` and `list` calls on the real home or from other `grok` use. Runs 1 and 2 (real home) left in `~/.grok/sessions`: one folder per working directory with a session folder (`chat_history.jsonl`, `events.jsonl`, `tool_definitions.json`, ...) and a `prompt_history.jsonl`, plus changes in `session_search.sqlite`, `settings_cache.json`, `experiments_remote.json`, `models_cache.json`, `logs/unified.jsonl`, `logs/mcp/codegraph.stderr.log` and the sessions' memtrace. No new top-level entry under `$HOME`.
- **Cleaning.** `grok sessions delete <id>` removed the two session folders and their search rows (`grok sessions search` then found nothing). It left `~/.grok/sessions/<folder>/prompt_history.jsonl` for each working folder; I removed those two folders by hand (they held only my harmless prompt). The caches and logs are shared and I left them. The `/private/tmp/clowdy-grok-check-505/cwd` folder under `~/.grok/sessions` belongs to the earlier pass, not removed.
- **Titles.** None. The run emits no `session_info_update` (searched `updates.jsonl` and `events.jsonl` of the session: only tool-call titles in run 1). `title_refresh_idx` is `0`, `session_summary` is empty, `modelUsage` shows one model call (`modelCalls: 1`). A title for a chat from this agent would have to be asked for.
- **Failure.** With no login (`GROK_AUTH_PATH=/tmp/ptv/nonexistent-auth.json`, empty homes): exit 1 in 0.75 s, stdout `{"type":"error","message":"Not signed in. ..."}`, stderr `Error: Not signed in...`. It does not wait for a browser or a code.
- **Title text of run 4:** `Fix Settings Page Login Redirect` for `Write a title of 3 to 6 words for this message: fix the login redirect on the settings page` with system line `You write short titles. Reply with the title only, nothing else.`.
- **The 30 s of the earlier pass.** That call used default effort and 24 tools (14K input tokens). At `--reasoning-effort low` with no tools the runs here took 1.1 to 1.6 s of model time, 3.3 s wall including start.

## Criteria

1. No tools usable: pass. 0 tools in the request (read from the session's `tool_definitions.json`) and the model's `date` and file requests did nothing.
2. No session left behind: **partly**. A session is written to `GROK_HOME`, which is the throwaway folder; nothing reaches `~/.grok`. The run has no no-persist flag, so the recipe has to delete that folder (or `grok sessions delete` it).
3. The person's configuration: pass with the isolated `HOME` and `GROK_HOME`. Not with the real home (run 1 and 2).
4. Our instruction replaces the system prompt: pass (`--system-prompt`).
5. Parseable, exit code: pass with the `is_error` rule above. Plain exit code is not enough.
6. About 30 s: pass, 1.3 to 3.3 s.
7. Empty temp folder: pass (the working folder stayed empty in every run).

## What the page cannot promise

- A tool added in a later version is not in the denylist. Re-read `tool_definitions.json` from a session of the new version, or check `tools.length` after an update, before trusting it. There is no "deny everything" flag; `--tools` with a name that matches nothing leaves all tools on.
- The recipe interface (`Recipe.env`) is fixed per agent, while `HOME` and `GROK_HOME` have to be a folder that exists and is cleaned up. A recipe needs either a fixed folder under the data directory (each run adds a session folder: needs a cleanup) or a hook to create one per run. Not decided here.
- `XAI_API_KEY` and other `GROK_*` variables of the person's own environment were not tested; the daemon's `target.env` would pass them. Not checked whether an API key in the environment takes the place of the login file.
- Two runs at once on the same isolated `GROK_HOME` both finished in 4.2 s with `success` and the same title (two session folders in it).
- The 5-minute stuck deadline (docs) and how a stalled network behaves were not run.
- Windows (`GROK_AUTH_PATH` and a different home) was not run.
- Whether `--reasoning-effort low` is accepted by every model, and what happens on a model that rejects it, was not run (one model, `grok-4.7`).

## Earlier pass (before this one)

On 2026-12-03 a call with `--system-prompt 'Reply with one short title only' --no-memory --no-subagents --disable-web-search --permission-mode plan` on the real home returned `Fix Settings Login Redirect` in 30.131 s and left a session with tool definitions under `~/.grok/sessions`. It exited 0. `--no-plan` conflicts with `--permission-mode plan` (exit 2). `grok sessions delete 01a239f5-1ec5-7a53-8e5f-8d737544e5c2` reported success. That candidate stays rejected: it was slow and its tools and the person's files were not off.
