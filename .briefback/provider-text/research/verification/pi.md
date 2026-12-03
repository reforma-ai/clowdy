# Pi

Verdict: **pass**, with one condition. The one-shot runs with no tools, no session, none of the person's instruction files, Clowdy's line as the whole system prompt, plain-text output, an exit code that means something, in about 0.25 s. The condition: the agent dir must be an isolated one, so a person's Pi login in `~/.pi/agent/auth.json` is not used by this recipe (see Limits).

Observed 2026-12-03 on `@earendil-works/pi-coding-agent` 1.7.0 (`pi`), Node 26.5.0, macOS arm64. Installed with `bun add --ignore-scripts` into a temp folder; run with a fake `HOME`. A stand-in server (a small Bun server that logs each request body and streams a fixed `Fix Settings Login Redirect`) was the model. No real model call, no login, no sign-in.

## The command that passed

Prompt on standard input. Environment: nothing beyond the person's own (the run also passed with a fake `HOME`; `HOME` is not read for anything once `--agent-dir` is set).

```
pi --print --no-session --no-tools --no-extensions --no-skills --no-prompt-templates \
   --no-context-files --no-mcp --no-approve --offline --thinking off \
   --system-prompt '<instruction line>' \
   --agent-dir <empty temp dir that holds models.json or an auth.json> \
   --provider <provider> --model <model id>
```

`models.json` in the agent dir, for a local or OpenAI-compatible endpoint (Ollama, LM Studio and the like speak the same API):

```json
{ "providers": { "standin": { "baseUrl": "http://127.0.0.1:18081/v1", "api": "openai-completions", "apiKey": "dummy-key", "models": [ { "id": "stand-in" } ] } } }
```

Run in an empty cwd. Answer: standard output, trimmed. `--print` writes only the final text and a newline. `--mode json` also works and prints JSONL (`message_end` with the assistant text, then `agent_settled`), but the plain text is enough because the exit code is reliable.

## What the request log showed

One request per run. The same shape in every variant:

- `POST /v1/chat/completions`, `stream: true`, keys `model, messages, stream, stream_options, store, max_completion_tokens`. **No `tools` key at all** with `--no-tools`. A control run without `--no-tools` sent `tools: [read, bash, edit, write]`.
- `messages[0]` role `system`: `Reply with one short title only\n\n<cwd>\n/private/tmp/.../pi-final-cwd\n</cwd>`. Our text replaces Pi's own prompt. The only addition is a `<cwd>` block with the working directory path. `messages[1]` role `user`: exactly the stdin text.
- No title request, no second request. A Pi print run sends no title event of its own; the 80-character truncation named in `pi.md` belongs to `pi-acp`, which this run does not use.

## Tools

- Control (tools on, a server that answers with a `bash` call when one is offered): Pi ran it and the folder got `PROBE-date.txt` and `PROBE-file.txt`. So the harness can see a tool run.
- Candidate (`--no-tools`) against the same server: no tool in the request, the answer came back as text, the folder stayed empty.
- Candidate against a server that returns a `bash` call even though none was offered: Pi did not run it. The next request carried a tool message `Tool bash not found`, the answer was returned, the folder stayed empty. So a model that invents a call cannot make Pi run anything.

## Instruction files

Decoy files, each holding a marker, were placed in a decoy `HOME` (`~/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.pi/agent/AGENTS.md`), in the parent folder of the cwd (`AGENTS.md`), in the cwd (`AGENTS.md`, `CLAUDE.md`, `.pi/SYSTEM.md`, `.pi/APPEND_SYSTEM.md`, `.pi/settings.json`), and in a decoy "owner" agent dir (`AGENTS.md`, `CLAUDE.md`, `SYSTEM.md`, `APPEND_SYSTEM.md`, `settings.json`, a skill, a prompt template).

| Run | Reached the model |
| --- | --- |
| Candidate without `--no-context-files`, decoy cwd | Yes: the `AGENTS.md` of the cwd and of its parent folder, inside `<project_context>` (a `CLAUDE.md` beside an `AGENTS.md` was not added). `~/AGENTS.md` and the decoy home's `~/.pi/agent/AGENTS.md` did not (the agent dir was elsewhere, and the home is not a parent of the cwd). |
| Candidate with `--no-context-files` | None. Project `.pi/SYSTEM.md` and `.pi/APPEND_SYSTEM.md` were not read either (with or without `--no-approve`: print mode did not trust the project). |
| Owner-style agent dir, all candidate flags | `APPEND_SYSTEM.md` of the agent dir **still reached the model** as an `<addendum>` block. `AGENTS.md`, `CLAUDE.md`, `SYSTEM.md`, the settings' own text, the skill and the template did not. |
| Same agent dir without `--system-prompt` | `SYSTEM.md` replaced the default prompt and `APPEND_SYSTEM.md` was added. |

So `--no-context-files` is required and an isolated agent dir is required. `--system-prompt` wins over `SYSTEM.md`, and `--no-context-files` does not stop `APPEND_SYSTEM.md`.

## Session and files

`--no-session` left nothing: the cwd stayed empty, the agent dir held only `models.json` plus two `{}` files Pi created on start (`auth.json`, mode 0600, and `models-store.json`), and nothing was written under the decoy `HOME`. Running Pi without `--agent-dir` (a plain `--help`) creates `~/.pi/agent/auth.json` and `models-store.json` in the home, so the flag must always be given.

## Exit code and time

| Case | Exit | Time |
| --- | --- | --- |
| Success | 0, stdout `Fix Settings Login Redirect`, stderr empty | 0.25 s |
| Endpoint refuses the connection | 1, stderr `Connection error.: connect ECONNREFUSED ...` | 16 s (retries) |
| HTTP 401 | 1, stderr `401: {...}` | 1 s |
| HTTP 500 | 1, stderr `500: {...}`, four requests (retries) | 15 s |
| Unknown provider | 1, stderr `Unknown provider` | instant |
| Unknown model id on a known provider | **0**, a warning on stderr, then the call goes out with that id | normal |

Stdout stays empty on a failure, so "exit 0 and non-empty stdout" is the success test. A 30 s timeout still bounds the retry cases.

## Limits and what was not checked

- **The person's own Pi login is not reachable by this recipe.** Credentials live in `<agent-dir>/auth.json` or in `models.json`. An isolated empty agent dir has neither. Options: pass the key with `--api-key` after `pi auth print-api-key --provider <p>` (exists in 1.7.0, prints the resolved key from the person's dir; tested only against the dummy key), or copy `auth.json` into the temp dir (copies a secret), or use the person's agent dir and accept that `APPEND_SYSTEM.md` and `settings.json` apply. This is a decision for the recipe, not an obstacle for a local model, where `models.json` in the temp dir is all that is needed.
- OAuth providers (a subscription login) were not tried: no sign-in was allowed.
- A real hosted model, and whether one sends tool or thinking parameters of its own, was not run. `--thinking off` is a flag the stand-in accepted; a real reasoning model was not asked.
- Whether Pi makes a network call at start (catalog from pi.dev, version check) was not captured. `--offline` is in the command to turn it off; the run took 0.25 s with it.
- `pi-acp` (the adapter the daemon starts) was not installed and not run: its title truncation is from the earlier source read.
- Windows was not tried.
