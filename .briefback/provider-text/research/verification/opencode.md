# OpenCode

Verdict: **pass**, with a custom agent in `OPENCODE_CONFIG_CONTENT` and four environment variables. A bare `opencode run` fails four of the seven conditions (12 tools, OpenCode's own prompt, a second model call for a title, a saved session). The recipe below passes all seven, keeps the person's login, and runs in about 1 s.

Observed 2026-12-03 on `@opencode/cli` 2.4.4 (`opencode v2.4.4`, the 2.x line the daemon installs; the 1.x line `opencode-ai` was not run), macOS arm64. Installed with `bun add --ignore-scripts` into a temp folder. `postinstall.mjs` was read and not run: it only links the platform binary, which `bun` had already placed at `node_modules/@opencode/cli-darwin-arm64/bin/opencode`, and that binary was run directly. A stand-in server (a small Bun server that logs request bodies and streams a fixed `Fix Settings Login Redirect`) was the model. The CLI took a custom OpenAI-compatible endpoint without trouble, so a local model (Ollama, LM Studio) goes the same way.

## The command that passed

Prompt on standard input. Run in an empty temp folder.

```
opencode run --standalone --archived --title t --agent text -m <provider>/<model>
```

Environment, besides the person's own (`HOME` and the other `XDG_*` stay the person's, which keeps the login):

| Variable | Value | Why |
| --- | --- | --- |
| `XDG_CONFIG_HOME` | an empty temp folder | the person's `~/.config/opencode` (its `AGENTS.md`, `opencode.json`) is not read |
| `OPENCODE_DB` | a file in a temp folder | the session goes to a database that is thrown away, not into the person's `opencode.db` |
| `OPENCODE_DISABLE_PROJECT_CONFIG` | `1` | no project `AGENTS.md` or `opencode.json` of the working folder |
| `OPENCODE_DISABLE_CLAUDE_CODE` | `1` | no `~/.claude/CLAUDE.md` fallback |
| `OPENCODE_DISABLE_AUTOUPDATE` | `true` | no update check |
| `OPENCODE_DISABLE_MODELS_FETCH` | `1` | no catalog download at start (run with it; not measured without it) |
| `OPENCODE_CONFIG_CONTENT` | the JSON below | the agent, with the title agent off |

```json
{
  "default_agent": "text",
  "agents": {
    "text": { "mode": "primary", "description": "text only", "system": "<instruction line>",
              "permissions": [ { "action": "*", "resource": "*", "effect": "deny" } ] },
    "title": { "disabled": true }
  },
  "instructions": [], "snapshots": false, "share": "disabled", "automations": false, "websearch": false, "warming": false
}
```

For a stand-in or local model the same JSON also carries `"provider": { "standin": { "npm": "@ai-sdk/openai-compatible", "name": "Stand-in", "options": { "baseURL": "http://127.0.0.1:18082/v1", "apiKey": "<dummy>" }, "models": { "stand-in": { "name": "Stand-in" } } } }` and `"model": "standin/stand-in"`. No package was downloaded for it (`@ai-sdk/openai-compatible` is built in). This is the 2.x config spelling (`agents`, `permissions` as a list of `{action, resource, effect}`, `system`). The old spelling the daemon uses for `ask` (`agent.<id>.prompt`, `permission`, `tools`) did **not** define an agent in 2.4.4: `agent.text` did not appear in `opencode debug agents`.

Answer: standard output of the default format, trimmed. It is the bare text. The `> text · <model>` banner goes to standard error. `--format json` prints events (`step_start`, `text` with `part.text`, `step_finish`; a failure is a line `{"type":"error",...}`); the plain text is enough, with the exit code.

`--standalone` is required: without it `run` talks to the shared background service, and an already running service keeps the configuration it started with (observed: `debug agents` against a service started earlier ignored a new `OPENCODE_CONFIG_CONTENT`). `opencode debug ...` commands leave such a service running (`opencode serve --service`), `run --standalone` leaves nothing: its private `serve --stdio` child exits when the CLI is killed with SIGTERM or SIGKILL.

## What the request log showed

Final run: **one** request. `POST /v1/chat/completions`, keys `model, messages, stream, stream_options, max_completion_tokens`: **no `tools` key**. `messages[0]` role `system`: `Reply with one short title only` + `# Your Model` (name, provider id, model id) + date + an `<env>` block (working directory, platform). OpenCode's own harness prompt is gone. `messages[1]`: exactly the stdin text.

Compare the bare run (`opencode run --standalone --format json -m ...`): request 1 carried **12 tools** (`edit, glob, grep, question, read, shell, skill, subagent, webfetch, websearch, write, execute`) and OpenCode's harness prompt; request 2 was a **title** call (below). Setting `system` alone is not enough; the deny-all rule is what removes the tools from the request.

## Tools

- Control (default agent, a server that answers with a `shell` call when one is offered): OpenCode ran it, the folder got `PROBE-date.txt` and `PROBE-file.txt`.
- Candidate against the same server: no tool offered, text answer, empty folder.
- Candidate against a server that returns a `shell` call although none was offered: the next request carried a tool result `No tool named "shell" is currently available`, the folder stayed empty.

## Instruction files

Decoys with markers: a global `~/.config/opencode/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.agents/AGENTS.md`, a parent folder `AGENTS.md`, and in the git working folder `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, a `.claude/skills/decoy` skill.

| Run (candidate agent) | What reached the model |
| --- | --- |
| no switches | global `AGENTS.md`, project `AGENTS.md` (each as `Instructions from: <path>`) |
| `OPENCODE_DISABLE_PROJECT_CONFIG=1` and `OPENCODE_DISABLE_CLAUDE_CODE=1` | global `AGENTS.md` still there. `OPENCODE_CONFIG_PROJECT_DISABLE=1` gave the same |
| plus `XDG_CONFIG_HOME` empty | nothing |
| `XDG_CONFIG_HOME` empty, no other switch | `~/.claude/CLAUDE.md` and the project `AGENTS.md` |
| `XDG_CONFIG_HOME` empty and only `OPENCODE_DISABLE_CLAUDE_CODE` | the project `AGENTS.md` |
| `XDG_CONFIG_HOME` empty and only `OPENCODE_DISABLE_PROJECT_CONFIG` | `~/.claude/CLAUDE.md` |

All three switches are needed. The skill and the parent folder's `AGENTS.md` did not reach the model in any run (the `text` agent denies the skill tool; the walk stopped at the git root). In an empty temp folder (not a repository) the project switch is a guard only.

## Title

OpenCode's own title call is a second model request with a hidden `title` agent: system prompt `You name conversations so the user can find them later...`, user text `Here is the first message of the conversation: <message>...`, and, in the log, `reasoning_effort` in the body. It fires on every `run` (one extra request, about the same time again). Either `agents.title.disabled: true` or `--title <anything>` stopped it (one request, nothing late within 3 s). The recipe uses both.

## Session and files

With `OPENCODE_DB` the session landed in the named database (356 KB with the schema) and the person-side `opencode.db` kept its size and time. Without it `run --archived` still stored the session in `<data>/opencode.db`. `--archived` hides a session from lists; it does not remove it. No flag for "no session" exists; deleting after the fact is `opencode session delete`, not tried.

Writes by the final run, with a decoy "person" home (`HOME` with `~/.local/share/opencode/auth.json`, `~/.config/opencode/{AGENTS.md,opencode.json}`, `~/.claude/CLAUDE.md`) compared before and after: one new file, `~/.local/share/opencode/log/opencode.log` (5 KB). Nothing in the working folder. The login in `auth.json` (a decoy key for the stand-in provider) was used: the request's `Authorization` header ended with the decoy key.

## Exit code and time

| Case | Exit | Time |
| --- | --- | --- |
| Success | 0, stdout the answer | 0.6 s to 1.3 s |
| HTTP 401 | 1, `--format json` error `provider.auth`; default format prints `Error: ...` on stderr | 0.5 s |
| HTTP 500 | 1 only after retries | 80 s |
| Connection refused | 1 only after retries (`provider.transport`) | 82 s |
| Hosted free model over its quota | 1, stderr `Error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go...` | 1.6 s |

500 and a refused connection retry with growing delays: the daemon's 30 s limit ends them first. Success is "exit 0 and non-empty stdout".

## Real calls

Three real calls to hosted free models (`opencode/deepseek-v4.1-flash-free`, `opencode/nemotron-3.5-lightning-free`, `opencode/big-pickle`) from the fake home, no login: all three failed at once with `Free usage limit reached`. No real answer was obtained, so a real model's tool and title behaviour is unchecked. Nothing was signed in.

## What was not checked

- A real hosted model, a real login (`auth.json` of an OAuth or subscription provider), and models that need a provider package downloaded at run time (they would write to the cache folder, `~/.cache/opencode`).
- Whether `OPENCODE_DISABLE_MODELS_FETCH` is needed or harmful with a real built-in provider.
- The `opencode-ai` 1.x line (the daemon allows it on `PATH`): spelling and flags differ; `agents`/`permissions` are 2.x config.
- `opencode session delete` as another way to leave nothing behind.
- ACP (`opencode acp`) titles: from the earlier docs read, not run.
- Windows.
