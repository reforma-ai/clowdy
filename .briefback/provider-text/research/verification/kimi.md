# Kimi

Verdict: **pass, with one break in the recipe shape**: Kimi takes the prompt only as the value of `-p`, never from standard input. Everything else holds: no tools, our text as the whole system prompt, no instruction files, a meaningful exit code, and with an isolated data folder no session is left in the person's folder. The earlier page's "No" (no `--system-prompt`, no tool switch) missed `--agent-file`, whose body replaces the system prompt and whose `tools: []` removes every tool.

Observed 2026-12-03 on `@moonshot-ai/kimi-code` 2.8.1 (`kimi`), Node 26.5.0 (the package needs 22.19 or newer). Installed with `bun add --ignore-scripts` into a temp folder, run with a fake `HOME`. The package's `postinstall.mjs` (it only replaces shims of an older global install) was read, not run. A stand-in server (a small Bun server that logs each request and streams a fixed `Fix Settings Login Redirect`) was the model. No login was made and no real model was called.

## The command that passed

An agent file the daemon writes once (not the person's folder), `text-only.md`:

```
---
name: text-only
description: Replies with text only
tools: []
---
<instruction line>
```

`name` must be kebab-case, `description` and a non-empty body are required (the parser throws otherwise). The `tools` key lists allowed tools; `[]` allows none, `*` allows all. Then:

```
kimi --agent-file <path to text-only.md> --output-format stream-json -p '<the prompt>'
```

Environment: `KIMI_CODE_HOME=<empty temp folder>` and, for a custom or local OpenAI-compatible endpoint, `KIMI_MODEL_NAME=<model>`, `KIMI_MODEL_API_KEY=<key or dummy>`, `KIMI_MODEL_PROVIDER_TYPE=openai`, `KIMI_MODEL_BASE_URL=<url>`. The allowed provider types are `anthropic`, `openai`, `openai_responses`, `google-genai` and `kimi`. `HOME` stays the person's and is not touched. Run in an empty temp folder.

**The prompt is an argument.** `-p -` sends the two characters `-`; `-p ""` fails (`Prompt cannot be empty`); `-p @file` sends the text `@file`; without `-p` and with a pipe, Kimi starts its interactive screen and prints terminal escape codes. So the recipe's "prompt on standard input" cannot be met and `Recipe.args(instructions)` has no prompt to put there: the daemon needs its `custom` capability, or the recipe interface needs the prompt. A 200 KB prompt as one argument worked on macOS; Linux caps one argument near 128 KB, which was not run.

**Answer:** with `--output-format stream-json`, standard output is JSON lines: `{"role":"meta","type":"system.version",...}`, then `{"role":"assistant","content":"<text>"}`, then `{"role":"meta","type":"session.resume_hint",...}`. Take the `assistant` lines' `content`. In the default text format stdout is `• <text>` (a bullet and a space in front) and stderr carries `kimi version 2.8.1` and `To resume this session: kimi -r <id>`; stream-json is the cleaner one. Exit code 0 on success, 1 on any failure.

## What the request log showed (final run)

One request. `POST /v1/chat/completions`, keys `model, messages, prompt_cache_key, stream, stream_options`: **no `tools` key**. `messages[0]` role `system`: exactly the instruction line. `messages[1]`: the prompt. Two `user` messages follow, both `<system-reminder>` blocks: today's date and timezone, and "Auto permission mode is active... Do NOT call AskUserQuestion". `-p` always runs in that auto mode; there is nobody to ask.

The same run with no agent file (`kimi -p ...`) sent: the 25 tools (`Agent, AgentSwarm, AskUserQuestion, Bash, CreateGoal, CronCreate, CronDelete, CronList, Edit, ExitPlanMode, FetchURL, GetGoal, Glob, Grep, Read, ReadMediaFile, SetGoalBudget, Skill, TaskList, TaskOutput, TaskStop, TodoList, UpdateGoal, WaitFor, Write`) and Kimi's own system prompt ("You are Kimi Code CLI..."). No title request in any run (see Title).

## Tools

- Control (default agent, a server that answers with a `Bash` call when one is offered): Kimi ran it, the folder got `PROBE-date.txt` and `PROBE-file.txt`.
- Candidate (`tools: []`) against the same server: no tool offered, text answer, empty folder.
- Candidate against a server that returns a `Bash` call although none was offered: the next request carried the tool result `Tool "Bash" is disabled by the active tool policy`, the folder stayed empty.

## Instruction files

Decoys with markers: `~/.kimi-code/AGENTS.md`, `~/.agents/AGENTS.md`, `~/.claude/CLAUDE.md` and a skill in `~/.claude/skills`, a parent folder `AGENTS.md`, and in the git working folder `AGENTS.md`, `CLAUDE.md`, `.kimi-code/AGENTS.md`.

- Default agent (positive control): four of them reached the model: the home `.kimi-code/AGENTS.md`, the home `.agents/AGENTS.md`, the working folder's `AGENTS.md` and its `.kimi-code/AGENTS.md`. `CLAUDE.md`, the parent's `AGENTS.md` and the skill did not.
- `--agent-file` with the person's decoy data folder in place (`KIMI_CODE_HOME` pointing at it): none. With an isolated folder, and with `--skills-dir <empty>` as well: none. So the agent file replaces the part of the prompt that embeds `AGENTS.md`; an isolated data folder is for the session and the login, not for the files.

## Session and files

No flag keeps Kimi from saving a session: the options list has no `--no-session` (the source has no such switch), and `kimi session` has only `list`. Every run created `sessions/<folder slug>/session_<id>/` (with `agents/`, `logs/`, `state.json`), an entry in `session_index.jsonl` and `projects.json`, and a `workspace-trust` marker. Hence the isolated `KIMI_CODE_HOME`: the whole folder is the daemon's to delete. A before and after listing of a decoy home with `KIMI_CODE_HOME` elsewhere showed **no change**.

Also written into the data folder on a run: `device_id`, `config.toml` and `tui.toml` (commented templates), `region.json` (`authState: logged-out`), `bin/fd` (a 3 MB executable copied in), `logs/kimi-code.log`, a `cache/query-store`, `updates/latest.json` and `updates/rollout.log`, and `cache/client-configs/...survey_popup.json`. The last two are fetched from the network at start (`"source":"cdn"` in `latest.json`): Kimi calls home on every run, outside the model request, and that traffic was not captured. Telemetry is an empty folder.

## Title

None. One request per run with the env-defined model, no title call and no title text anywhere in the session folder. The earlier source read says the title call (`fetchChatTitle`) exists only for the OAuth Kimi provider, so a person signed in with Kimi's own login may see a second request; not run.

## Exit code and time

| Case | Exit | Time |
| --- | --- | --- |
| Success | 0 | 1.8 s to 3.5 s |
| HTTP 401 | 1, stderr `error: failed to run prompt: Prompt turn ended with reason: failed`, stdout only the version line | 1.3 s |
| Connection refused | 1, same message | 1.7 s |
| HTTP 500 | 1 after up to 10 attempts (`turn.step.retrying` events) | 145 s |
| Empty `-p ""` | 1, `Prompt cannot be empty` | instant |

The 30 s limit ends the 500 case. Success is exit 0 with a non-empty `assistant` content.

## What was not checked

- The person's Kimi login (OAuth, a device-code login via `kimi login`, which was not run). It lives in the data folder (or a keyring), so an isolated `KIMI_CODE_HOME` loses it; a recipe for a logged-in person would have to use the person's folder and delete the session after, which has no command (`session` has `list` only) and was not tried.
- Windows, and the Linux argument size limit for a long prompt.
- Whether the start-up fetches (`latest.json`, client configs) send anything about the person: only the files they produced were read.
- A real hosted model and its reasoning or tool parameters (the env model defaults to capabilities `image_in, thinking`; the request carried no `reasoning` key).
- The `acp` mode and its title: not run.
