# Qwen

Verdict: **pass**, for a custom OpenAI-compatible endpoint (a local model, or an API key). A recipe exists that sends one request with no tools, our line as the whole system prompt, no instruction files, no saved chat, parseable JSON, in about 0.5 s. Two conditions: the tool list is a long deny list that must be checked in the output, and a person who is logged in through Qwen's own settings is reached only by a second, noisier variant (below). The earlier page's "No" is out of date: `--bare` (not named there) and `--chat-recording=false` change the picture.

Observed 2026-12-03 on `@qwen-code/qwen-code` 0.29.2 (`qwen`), Node 26.5.0, macOS arm64. Installed with `bun add --ignore-scripts` into a temp folder, run with a fake `HOME`. A stand-in server (a small Bun server that logs each request and streams a fixed `Fix Settings Login Redirect`) was the model. No real model call (Qwen's own login is gone: `qwen auth` is "removed" in `--help`; no hosted free endpoint was used).

## The command that passed (variant A, fully isolated)

Prompt on standard input. Run in an empty temp folder.

```
qwen --bare --safe-mode --chat-recording=false --output-format json \
     --auth-type openai --openai-base-url <url> --openai-api-key <key> -m <model> \
     --system-prompt '<instruction line>' \
     --exclude-tools edit,get_goal,notebook_edit,read_file,run_shell_command,update_goal,read_mcp_resource,skill,zoom_image,grep_search,cron_list,cron_delete,autofix_pr,web_fetch,list_agents,task_stop,glob,enter_worktree,exit_worktree,record_artifact,tool_search,search_memory,report_findings,tool_call,agent,send_message,cron_create,loop_wakeup,manage_memory,write_file,structured_output,ask_user_question,todo_write,save_memory,web_search,lsp,exit_plan_mode
```

Environment: the person's own, plus `QWEN_HOME=<empty temp folder>`. `HOME` stays the person's. With the base URL a local server (Ollama, LM Studio) the key is a dummy.

The first 36 names in `--exclude-tools` were seen: the tools 0.29.2 listed in its own `init` event, or sent in a request in one of the modes, or (`write_file`) offered to the memory subagent. The last seven (`structured_output`, `ask_user_question`, `todo_write`, `save_memory`, `web_search`, `lsp`, `exit_plan_mode`) are guesses from `--help` and from other agents; unknown names were accepted without a warning.

**Answer:** standard output is a JSON array: `[{"type":"system","subtype":"init","tools":[],...}, {"type":"assistant",...}, {"type":"result","subtype":"success","is_error":false,"result":"<text>",...}]`. Take the last `type: "result"`, require `is_error !== true` and a string `result`, **and require the `init` entry's `tools` to be `[]`**. The deny list is the only thing that removes tools (below); a newer `qwen` with a new tool would otherwise slip through, and `init.tools` shows it.

## What the request log showed (variant A, final run)

One request. `POST /v1/chat/completions`, keys `messages, max_tokens, model, stream, stream_options`: **no `tools` key**. `messages[0]` role `system`: exactly `Reply with one short title only`. `messages[1]` role `user`: two `<system-reminder>` blocks (date, OS, shell, the working folder and its listing; the approval mode) and then the stdin text. No memory block, no skills list, no language file.

The same CLI with only the endpoint flags (no `--bare`, `--safe-mode`, `--chat-recording=false`) sent: a system prompt that was our line followed by the contents of `output-language.md` and an auto-memory block, a user message that carried the full skills list, 6 tools, **a second request** (a "managed memory extraction subagent" with 5 tools and the whole conversation), and wrote a chat file.

## Tools (what removes them)

| Flag | Tools in the request |
| --- | --- |
| none | `glob, grep_search, read_file, skill, tool_call, tool_search` |
| `--bare` alone, or with `--safe-mode`, `--chat-recording=false` | `edit, get_goal, notebook_edit, read_file, run_shell_command, update_goal` |
| `--exclude-tools` naming all six | none |
| `--core-tools nosuchtool`, `--core-tools ""`, `--exclude-tools '*'`, `--approval-mode plan` | unchanged: six tools (the flags are not an allow-list or a wildcard) |
| `--safe-mode` alone, with the six names excluded | three tools remained (not identified) |

Probes with a server that calls a shell tool: control (tools on, `--yolo`): `run_shell_command` ran, folder got `PROBE-date.txt` and `PROBE-file.txt`. Candidate (full deny list) with `--yolo` and a server that returns `run_shell_command` although none was offered: the tool result was `... permission ... was declined. Matching deny rule: "run_shell_command"`, the folder stayed empty. So even a call the model invents is refused, also in yolo mode.

`--approval-mode plan` was tried and left out: it adds a "Plan mode is active..." reminder to the user message, which a small model can take as part of the task.

## Instruction files

Decoys in a decoy home (`~/.qwen/QWEN.md`, `~/.qwen/AGENTS.md`, `~/.qwen/settings.json`, `~/.claude/CLAUDE.md`), a parent folder (`QWEN.md`) and the git working folder (`QWEN.md`, `AGENTS.md`, `CLAUDE.md`, `.qwen/settings.json`):

| Run | Reached the model |
| --- | --- |
| endpoint flags only | `QWEN.md` and `AGENTS.md` of the home and of the working folder (inside the system prompt, as `Context from: ...`), also in the memory request. `CLAUDE.md`, the parent's `QWEN.md` and the settings text did not. |
| `--bare` | nothing, with the home decoys in place and `QWEN_HOME` unset |
| `--safe-mode` | nothing |
| `--bare --safe-mode`, `QWEN_HOME` isolated | nothing |

## Session, files, the person's home

- `--chat-recording=false`: no `chats/*.jsonl` and no title file. The prompt text appears nowhere under the data folder (grep). Without it the baseline wrote `projects/<folder>/chats/<id>.jsonl` and a `.title.json` (`"source":"prompt"`, the first message verbatim: Qwen's own title is the prompt, no model call, no title request in any run).
- `QWEN_HOME` moves the whole data folder. With a decoy person home and `QWEN_HOME` elsewhere, a before/after listing of the home showed **no change**. The isolated folder received `installation_id`, `usage_record.jsonl`, `usage/token-usage-<month>.jsonl` (metrics: model, token counts, no text), an `.openai-logs-cleanup-*` marker and a `tmp/<hash>/scheduled_tasks.lock`.
- A run in the person's own `~/.qwen` (variant B below) additionally leaves `projects/<temp folder slug>/meta.json` and `memory/MEMORY.md`, `memories/MEMORY.md`, `output-language.md`, `extension-store/`, `extensions/`: a new project entry per run, because the working folder is a fresh temp folder every time.

## Exit code and time

| Case | Exit | Time |
| --- | --- | --- |
| Success | 0, JSON as above | 0.5 s to 1.7 s |
| HTTP 401 | 1, stderr JSON `{"error":{"message":"[API Error: 401 ...]","code":1}}` | 0.5 s |
| HTTP 500 | 1, same shape | 102 s (retries) |
| Connection refused | 1, same shape | 94 s (retries) |
| `--bare` without `--auth-type` | 1, stderr `No auth type is selected...` | instant |

A 30 s limit ends the retry cases; success is exit 0 with a non-error `result`.

## Variant B, the person's Qwen settings

`--bare` ignores `~/.qwen/settings.json` (E1: with an `openai` auth in settings and no flags it exited 1, `No auth type is selected`). Without `--bare` the settings are read (the request carried the decoy key from settings). So a person whose key or model provider lives in `~/.qwen/settings.json` can be served by `--safe-mode --chat-recording=false --exclude-tools <list> --output-format json --system-prompt ...` with no `--bare` and no `QWEN_HOME`: one request, no tools, no decoy files, `init.tools: []`, tested with a decoy settings file. The cost is the writes into the person's `~/.qwen` listed above, and the run also reads the person's settings file, so a `permissions` or `tools` entry there still applies (not tried).

## What was not checked

- Qwen's own login types: `qwen-oauth`, `qwen-subscription` (`--auth-type` choices) and their token files; Anthropic, Gemini and Vertex auth types. Only the `openai` type was run.
- A real hosted model, and whether one adds tool or reasoning parameters (`--bare` run showed `max_tokens` only).
- Whether a future release adds a tool: only the `init.tools` guard, not a test, covers it.
- `--max-wall-time` and `--max-tool-calls`: not needed, not run (`--max-tool-calls 0` is documented as not removing schemas).
- The ACP path (`qwen --acp`) and its `session_info_update` title: not run.
- Windows.
