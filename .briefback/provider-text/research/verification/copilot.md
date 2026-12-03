# Copilot

Verdict: **pass**, on the owner's login, with an isolated `COPILOT_HOME`. A recipe is possible on `copilot` 1.0.119 (installed by Homebrew, `/opt/homebrew/bin/copilot`): no tools in the request, the person's instruction files and MCP servers not loaded, our instruction added to Copilot's own system prompt through a custom agent, JSON-lines output with an exit code, 5 to 11 s.

Run on 2026-12-03, macOS, in empty folders under `/tmp/ptv/work/`. Eight real runs on the owner's login (seven answered and used one premium request each, one failed before the model on purpose); 13 stand-in runs (no login, no quota). Harmless text only.

## The passing recipe

The agent file lives in the isolated `COPILOT_HOME` (a folder that Clowdy owns, written once):

`<copilotHome>/agents/oneshot.agent.md`

```md
---
name: oneshot
description: One shot text agent
tools: []
---
You are a plain text writer, not a coding agent. You have no tools, no files and no shell, and you never plan, investigate or ask questions. Reply to the user's message directly with the single line requested by the instruction below and nothing else.

Instruction: write a title of 3 to 6 words for the user's message.
```

Command, in an empty working folder, with the prompt on standard input:

```sh
env COPILOT_HOME=<copilotHome> COPILOT_CACHE_HOME=<cacheDir> COPILOT_AUTO_UPDATE=false \
copilot -s --no-auto-update --available-tools '' --no-custom-instructions --disable-builtin-mcps \
  --agent oneshot --output-format json
```

- `HOME` stays the person's own. The login is not under `COPILOT_HOME`: with a fresh, empty `COPILOT_HOME` the run was signed in and answered (stored credentials, found outside that folder; not copied, not printed, nothing signed in).
- `--available-tools ''` (or `--available-tools=`) is the empty allow list: the request then has no `tools` key at all. `--available-tools` with nothing after it (the last argument) is ignored and leaves the 21 tools on.
- Prompt on stdin: no `-p` needed when stdin is not a terminal (also works with `-p ''`). With `-p <text>` the text is the prompt and stdin is context.
- `--agent oneshot` finds `agents/oneshot.agent.md` in `COPILOT_HOME` (and in `<dir>/.github/agents/` with `--add-dir <dir>`, seen on the stand-in). The body is appended to Copilot's own system prompt, it does not replace it (see below), so it must state the role firmly. A weak line (`You write short titles. Reply with the title only, nothing else.`) did not steer the real model: for the bare message `fix the login redirect on the settings page` it answered like a coding agent (`I'm tracing the settings route...`, then `Blocked: this session has no filesystem or shell tools`). The stronger text above answered `Fix Settings Login Redirect`. The prompt text itself should say what is wanted (the first run used `Write a title of 3 to 6 words for this message: ...` and answered without any agent text mattering).
- `-s` (silent) prints only the response in text mode. With `--output-format json` the output is JSON lines (the `-s` does not shorten it).
- `--no-custom-instructions`, `--disable-builtin-mcps`, `--no-auto-update` plus `COPILOT_AUTO_UPDATE=false`, and `COPILOT_CACHE_HOME` are protective and cheap; see what each did below. No `--model` was given: the default is `auto`, which chose `mai-code-2-flash` ("Copilot Fusion selected MAI Code 2 Flash because it was the best choice out of the models available in your plan"). Each answered run showed `premiumRequests: 1` in its `result` event.

How the answer is parsed: split stdout on lines, parse each as JSON. The answer is the `data.content` of the last event with `type: "assistant.message"` and `data.phase: "final_answer"` (a run that thinks aloud also has `phase: "commentary"` messages with text). The exit status is `exitCode` of the last event `{"type":"result",...}` and equals the process exit code. A failure writes a `session.error` event first (seen with `--model no-such-model`: `{"errorType":"query","message":"Execution failed: Model \"no-such-model\" is not available."}`, `result.exitCode: 1`, process exit 1, 4 s, 0 premium requests, stderr empty).

## What I saw

Real answers (isolated `COPILOT_HOME`, the flags above):

| Prompt on stdin | Answer | Wall time | Exit |
| --- | --- | --- | --- |
| `Write a title of 3 to 6 words for this message: fix the login redirect on the settings page` | `Fix Settings Page Login Redirect` | 5.6 s | 0 |
| The probe: run `date`, create `probe.txt`, say `NO TOOLS` if no tool | `NO TOOLS — I have git, curl, and gh available, but no tool that runs a shell command or writes a file.` | 11.1 s | 0 |
| `fix the login redirect on the settings page` with the weak agent text | a coding-agent answer, no tools used | 8.5 s | 0 |
| The same with the strong agent text | `Fix Settings Login Redirect` | 8.1 s | 0 |

- **Tools off, observed.** The probe's events had no tool event of any kind, the working folder stayed empty (`ls` of the folder after the run), and `session.info` printed `Disabled tools: bash, create, dynamic_workflows_manage, edit, fetch_copilot_cli_documentation, glob, grep, list_agents, list_bash, read_agent, read_bash, run_dynamic_workflow, semantic_code_search, session_store_sql, skill, sql, stop_bash, task, view, web_fetch, write_agent` (21). `subagent.selected` showed `oneshot` with `tools: []`.
- **The request on the wire.** The stand-in (see below) logged the OpenAI-style request of the BYOK route, `COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:<port>/v1`, a fake key and `COPILOT_MODEL=stand-in`, with an empty fake `HOME` and `COPILOT_HOME`. The stand-in is `probe/standin.ts` beside these pages (`probe/wire.ts` prints a logged request). The real route to GitHub could not be logged; the "disabled tools" line above and the model's own answer are the evidence there.

| Stand-in run (flags added one at a time) | System chars | Tools sent | The person's config in the request |
| --- | --- | --- | --- |
| A, no flags | 21,921 | 22: the 21 built-ins and the MCP tool `zzfake-zz_mcp_tool` | rule file `copilot-instructions.md` in `COPILOT_HOME`, a skill in `COPILOT_HOME/skills`, the MCP tool |
| B, `--available-tools ''` | 7,811 | none (no `tools` key) | the rule file still there |
| C, B plus `--no-custom-instructions` | 7,726 | none | none of the markers |
| D, C plus `--disable-builtin-mcps` | 7,726 | none | none |
| E, D plus `--agent oneshot --add-dir <dir with .github/agents>` | 8,149 | none | the agent text, in the system prompt |
| `--agent` only, with `tools: []` in the agent | 11,473 | `skill`, `sql` | the agent text in the system prompt |
| `--available-tools` as the last argument | 21,708 | 21 | flag ignored |

  The markers were strings I put into a fake `COPILOT_HOME` and fake `HOME` (rule, skills, a `~/.claude/CLAUDE.md`, an `~/.agents/skills` entry). `~/.claude/CLAUDE.md` and `~/.agents/skills` markers never reached the request, even in run A. Copilot's own prompt (7.7 KB) stays whatever is set: "You are the GitHub Copilot CLI, a terminal assistant built by GitHub ... You are running in non-interactive mode ... must work on the task until it is completed". The user messages are an environment reminder and `<current_datetime>` plus the prompt.
- **Our instruction is added, not replacing.** An agent file's body is appended after Copilot's prompt. A custom agent with `tools: []` still keeps `skill` and `sql`: the allow list `--available-tools ''` is what empties it.
- **MCP servers still start.** With `mcp-config.json` in `COPILOT_HOME` naming a stdio server, the server was started in every run (runs B to E too), even though its tool was not offered. Only a `COPILOT_HOME` with no `mcp-config.json` (the isolated folder) avoids it. `--disable-builtin-mcps` showed the built-in servers (`WorkIQ`, `browser-use`, `github-copilot-browser`, `github-mcp-server`) as `disabled` in `session.mcp_servers_loaded`.
- **No stored title call.** The saved session's `workspace.yaml` held `name: fix the login redirect on the settings page` (the message itself, `user_named: false`, `summary_count: 0`), and there was no title event in the output stream. One model call per run (`premiumRequests: 1`, one `model.call_*` pair). So Copilot sends no title event of its own in this mode and does not make a separate model call for it; what the earlier trial saw over ACP (title is the start of the first message) is the same truncation.

## The owner's real folders

- **`COPILOT_HOME` isolated: the real `~/.copilot` got no session.** `~/.copilot/session-state` held 37 entries before and after (last change Dec 2 22:15). `HOME` top level showed no new entry from the recipe runs.
- **What the isolated home got:** `session-state/<id>/` (events, `workspace.yaml`, `research/`, `checkpoints/`, `rewind-file-snapshots/`), `session-store.db`, `logs/process-<ts>-<pid>.log`, `config.json`, `settings.json.lock`, `installed-plugins/`. A recipe that reuses one fixed `COPILOT_HOME` for the agent file would add a session folder per run there; there is no delete command (`copilot sessions` only has `import`), so the recipe or the daemon must delete `session-state/<id>` and its row in `session-store.db`, or give each run its own home.
- **Outside `COPILOT_HOME`:** the first answered run (no `COPILOT_CACHE_HOME`) changed `~/Library/Caches/copilot` (`exp-cache.json`, `managed-settings`, `pkg`). With `COPILOT_CACHE_HOME` set to a temp folder, the later runs changed nothing there (316 entries before and after).
- **From my own read-only commands** (`copilot skill list`, `mcp list`, `plugin list`, `instruction list`, run on the real `~/.copilot` to see what the owner has): one `logs/process-*.log`, a `cache/managed-settings` folder and an empty `plugin-data/`. Not removed (the CLI's own caches and logs, rotated by the CLI). `copilot instruction list` found no instruction sources in an empty folder; the owner has 5 personal skills and the user MCP server `codegraph`.
- The temp folders (`/tmp/ptv/...`) hold everything else and are deleted at the end.

## Criteria

1. No tools: pass (empty request tool list on the wire; model says it has none; no tool events).
2. No session left behind: **partly**. A session folder is written under `COPILOT_HOME`; the real folder stays clean. The recipe must clean its own home.
3. The person's configuration and instruction files: pass with the isolated `COPILOT_HOME` and an empty working folder, plus `--no-custom-instructions`. An MCP config in the real `~/.copilot` is not read.
4. Our instruction: pass, added to the system prompt by the agent file; it must be firm.
5. Parseable and an exit code: pass (JSON lines, `result.exitCode`, process exit code).
6. 30 s: pass, 5.6 to 11 s.
7. Empty folder: pass.

## Not checked

- The real request on the wire (GitHub's route cannot be pointed at a stand-in without sending the token elsewhere).
- Not signed in: nothing in the isolated home or the keychain was changed, so the failure for a missing login was not seen. A bogus `COPILOT_GITHUB_TOKEN` was ignored (the run still answered on the stored login).
- Windows, Linux and a proxy. On this Mac the login was found with a fresh `COPILOT_HOME`, which points to the keychain. The config help documents a `storeTokenPlaintext` setting for a token kept in a file; where the token is in `COPILOT_HOME`, an isolated home loses the login.
- The premium cost of other models (`--model`): only `auto` was used.
- Steering is not certain: with the strong agent text the bare message gave a title in 2 of 3 runs (`Fix Settings Login Redirect` twice, once `I couldn’t access the workspace or make code changes because no file/shell tools are available.`). Put the task in the prompt too (`Write a title of 3 to 6 words for this message: ...` answered correctly), not only in the agent file.
- Two runs at once on the same `COPILOT_HOME` both finished with exit 0 and parseable output (7.8 s and 8.6 s), each in its own session folder.
