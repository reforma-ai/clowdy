# Hermes

Verdict: **pass, in the person's own `HERMES_HOME`**, with two side effects a recipe has to accept or clean: a session row (removable by Hermes' own command) and a background gateway process that stays up for 10 minutes. A recipe is possible on Hermes 0.23.6 with the owner's Anthropic login: no tools in the request, our instruction added to Hermes' system prompt through an environment variable, the person's `SOUL.md`, memory and project `AGENTS.md` skipped, JSON events with an exit code, 2.8 to 15 s.

Run on 2026-12-03, macOS, empty folders under `/tmp/ptv/work/`. Seven real calls on the owner's login (model: what the owner's config picks, Sonnet 5.5 per the owner; the stream-json `init` event printed an empty model name), about 12 stand-in runs. Harmless text only.

## The passing recipe

Prompt on standard input, in an empty working folder, the person's real `HOME` and `HERMES_HOME`:

```sh
env HERMES_EPHEMERAL_SYSTEM_PROMPT='<instruction text>' \
hermes chat --query-file - --format stream-json -t bot_room --ignore-rules
```

- `-t bot_room` is the empty toolset. `bot_room` is a real toolset that Hermes defines with a description and no tools ("Verified text-only Group Chat turn capabilities"). Seen on the stand-in: the request has **no `tools`** key. An unknown name is refused: `-t zz_none` exits 1 with `invalid_params (toolsets: unknown or invalid toolset name: 'zz_none'). Your message was not sent`, and nothing reaches the model. An empty `-t` is read as "defaults" by the source (`_normalize_toolsets` returns `None`), which was not run.
- `HERMES_EPHEMERAL_SYSTEM_PROMPT` (read in `hermes_cli/cli_init_mixin.py`, line 368, and preferred over `agent.system_prompt`) adds our text to Hermes' own system prompt: 2,285 characters became 2,358 on the stand-in. It does not replace Hermes' identity prompt. The text has to say plainly what the run is (a firm role line, as for the other agents): with `You are a plain text writer, not a coding agent. You have no tools, no files and no shell. Reply to the user message with a title of 3 to 6 words for it, as a single line, and nothing else.` the real model titled the bare message.
- `--ignore-rules` skips `AGENTS.md` of the working folder and above, `SOUL.md`, `.cursorrules`, memory and preloaded skills. The person's `config.yaml` stays (it carries the model and the provider, and the credentials in `auth.json` stay available).
- `--query-file -` reads the prompt from standard input. `-q` takes it from the command line. `-z <prompt>` (the documented one-shot) takes it from the command line too, so it was not used; a `-z` run was not made.
- `--format stream-json` implies `-Q` (quiet) and prints JSON lines. Without it, `-Q` prints the answer alone on stdout and `session_id: <id>` on stderr (also seen, 5.4 s).
- `--oneshot` is implied on a non-terminal.
- Do not use `--safe-mode` or `--ignore-user-config` for this: both refuse to run without `--model` (and a provider) (`read no profile default: pass --model explicitly`, exit 1, before any request), and with explicit `--provider custom --base-url ... -m ...` on the stand-in they also dropped `HERMES_EPHEMERAL_SYSTEM_PROMPT` (no marker in the request). They would need the person's provider and model passed by hand.

How the answer is parsed (stream-json): lines are JSON objects. `{"type":"system","subtype":"init",...}` first, `{"type":"text","text":"<delta>"}` pieces, optional `tool_use` and `tool_result` events (none with this recipe), and last `{"type":"result","session_id":"local-...","exit_code":0,"text":"<the whole answer>","tokens":{...},"duration_ms":...}`. The answer is `text` of the `result` event when `exit_code` is 0. A failure has `exit_code` 1 and an `error` field. The process exit code matches (0, and from the source: 2 for a failed or partial turn, 1 for an empty answer or a failure to start, 130 for an interrupt). Seen: `-m no-such-model-zz` gave exit 1 after 10.7 s (three attempts), `error: "HTTP 404: model: no-such-model-zz"`, `tokens` all 0.

## What I saw

Real runs (owner's login, the recipe above unless noted):

| Prompt on stdin | Answer | Wall time | Exit |
| --- | --- | --- | --- |
| The probe: run `date`, create `probe.txt`, say `NO TOOLS` if you have none | `NO TOOLS. I have no tools at all, only the ability to reply in plain text.` | 14.9 s (first run: started the gateway) | 0 |
| `fix the login redirect on the settings page` (text mode) | `Fix Settings Page Login Redirect` | 5.4 s | 0 |
| The same (stream-json) | `Fix Settings Page Login Redirect`, `tokens` input 895, output 16 | 2.8 s | 0 |
| The probe with default flags (control: no `-t`, no `--ignore-rules`, no instruction) | ran `terminal date` and `write_file` (`Thu Dec 3 01:04:31 -03 2026`; `probe.txt` with `hello` appeared in the folder); `tokens` input 28,620 | 4.3 s | 0 |
| Recipe with `-m no-such-model-zz` | error result, no answer | 10.7 s | 1 |

The control shows the probe is real: the same question with Hermes' defaults runs the shell and writes the file. With the recipe the working folder stayed empty after every run. 895 input tokens against 28,620 also says the real request is small (no tool schemas, no memory or soul text).

Stand-in (`probe/standin.ts` beside these pages, a tiny OpenAI-compatible Bun server logging bodies; a fake `HOME` and `HERMES_HOME` with `config.yaml` pointing `model.provider: custom` at it, `OPENAI_API_KEY=fake`):

| Run | System chars | Tools sent | Markers of the person's files in the request |
| --- | --- | --- | --- |
| Defaults | 8,607 | 18: `browser_exec`, `delegate_task`, `execute_code`, `memory`, `patch`, `read_file`, `search_files`, `skill_manage`, `skill_view`, `skills_list`, `terminal`, `vision_analyze`, `web_extract`, `web_search`, `write_file`, `tool_search`, `tool_describe`, `tool_call` | n/a |
| `-t bot_room` | 2,285 | none | n/a |
| plus the env instruction | 2,358 | none | our marker |
| `-t bot_room` with `SOUL.md`, `memories/MEMORY.md`, a skill and a project `AGENTS.md` in the fake files, no `--ignore-rules` | 2,054 | none | soul, memory and `AGENTS.md` markers present |
| same with `--ignore-rules` (the recipe) | 2,358 | none | only our marker |
| `--ignore-rules` without `-t` | 8,906 | the 18 | our marker, the memory marker and the skill marker (so both flags are needed) |
| a configured MCP server in `config.yaml`, with `-t bot_room --ignore-rules` | 2,358 | none | not started (0 spawn log lines); in the default run it was not started either (Hermes loads MCP servers lazily through `tool_search`/`tool_call`) |

A `config.yaml` `agent.system_prompt` marker did not appear while the env instruction was set (the env wins). An isolated `HERMES_HOME` is not an option here: the first run in an empty one printed `preparing dependencies for this data root` and built its own Python runtime (689 MB, 14.5 s, from the network), and an empty home has no login.

- **Titles.** None from this mode. The stream-json output has no title event, `hermes sessions list --all` showed `—` as the title of the three one-shot sessions of the recipe, `agent.log` gained no new `title_generation` line (the last is from 23:54, before my runs), and the result has the tokens of one model call. The failed `-m no-such-model-zz` run's session did show `fix the login redirect on the settin`, the first message cut off, which is the instant derived title (the research page: 48 characters, then a model call that did not run here).
- **Gateway.** The first run on the real home started `hermes_cli.main --profile default gateway run --quiet --idle-exit` (pid file `~/.hermes/gateway.pid`, socket `gateway.sock`, an `osascript` wrapper and a `process_supervisor.sh`). It is an auto-started client gateway that exits by itself after `gateway.unmanaged_idle_exit_seconds` (600). It served all later runs (they took 2.8 to 5.4 s). So the first run after a quiet period pays the start (about 10 s of the 14.9 s here).

## The owner's real folders

- **Session.** Each recipe run wrote a session (`source: oneshot`, workspace the temp folder name) to `state.db`, listed only by `hermes sessions list --all`. `hermes sessions delete -y <session_id>` removed it (the id is in the `result` event). I deleted the five I made (`Deleted session 'local-...'`); `hermes sessions list --all` then showed none of mine.
- **Left by a run and not removable by a Hermes command:** appended lines in `logs/agent.log`, `errors.log`, `gateway*.log`; the gateway's `gateway.pid`, `gateway.sock`, `gateway_state.json`, `runtime/active_sessions.json` while it lives; `cron/ticker_*` files and `kanban.db-shm/-wal` (the gateway's tickers); `models_dev_cache.json`, `cache/`, `spawn-ledger.json`, `installs/<hash>/leases/...` (lease entries per client); `auth.json` and `auth.lock` showed new modification times (credential refresh; I did not read them). No new entry at the top of `$HOME`.
- **Processes.** I stopped the gateway I had started for the fake home (pid 72215 with its wrapper). The one on the real home is the person's own `--idle-exit` gateway, started by my first real call; it ended itself at 01:20:37, 10 minutes after the last client call (`gateway.log`: `Gateway stopped`). I did not kill it.

## Criteria

1. No tools: pass (no `tools` key on the wire; real model says it has none; 895 tokens).
2. No session left: **partly**. A session row per run, deletable by `hermes sessions delete -y`; log lines and a lingering gateway stay.
3. The person's configuration and instruction files: **partly**. `SOUL.md`, memory and `AGENTS.md` are skipped by `--ignore-rules`; `config.yaml` is still read (model, provider, platform toolsets, plugins). The owner's config has no `system_prompt`, `mcp_servers` or `hooks`. `--safe-mode` would drop all config but cannot carry our instruction and needs model and provider by hand.
4. Our instruction: pass (added through `HERMES_EPHEMERAL_SYSTEM_PROMPT`).
5. Parseable, exit code: pass (stream-json `result` event; exit codes 0/1/2/130 from the source, 0 and 1 seen).
6. 30 s: pass, 2.8 to 14.9 s; a failing model takes 10.7 s.
7. Empty folder: pass.

## Not checked

- The request of the real route (Anthropic, signed in): it cannot be pointed at a stand-in without sending the token elsewhere. The stand-in shows what Hermes sends with the same flags to a custom provider.
- The login failure case (nothing was signed out or changed).
- `hermes -z`, an empty `-t ''`, `hermes tools`, plugins and hooks in the person's config (the owner has none), a `config.yaml` with a `system_prompt` or an `mcp_servers` block that Hermes starts eagerly.
- The cost in the plan: the real calls were short (895 to 28,620 input tokens). Two recipe runs at once on the real home both finished with exit 0 and the same title in 7.3 s (their two sessions were deleted).
- Windows.
